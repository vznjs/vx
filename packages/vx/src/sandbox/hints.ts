// vx's notes beside a task's denials: what to grant, key or move. Each is
// a `hint`, never a denial of its own.

import path from 'node:path'
import os from 'node:os'
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import type { SandboxViolation } from '../exec/index.js'
import { lstatOrAbsent, procfsIsOwn, relPosix, statOrAbsent, taskGlobOf } from '../util/index.js'
import { bindableWrites } from './binds.js'
import { atOrUnder, isCredential, loopbackPorts, toRealPath } from './paths.js'
import { srtDefaultWritePaths } from './deny-scan.js'
import { hiddenLink, hiddenReadsOutside, refusedWritesOutside } from './violations.js'
import type { SandboxedRunArgs, Ended, Denials, Wrap } from './runtime.js'
import { taskTmpRoot } from './tmp.js'
import { bridgedPorts } from './bridges.js'

/**
 * vx's own notes beside the denials, each a `hint` never counted as one,
 * and all but the upstream note on a failure only, so none can redden a
 * pass. Pushed onto `denials.violations`.
 */
export function addHints(
  args: SandboxedRunArgs,
  ended: Ended,
  denials: Denials,
  baselines: Wrap['baselines'],
  hermetic: Wrap['hermetic'] = [],
  hermeticAllow: Wrap['hermeticAllow'] = [],
): void {
  const { exitCode, signs, outTail, errTail } = ended
  const { recorded, violations, grantedRead } = denials
  // A write refused past the wall is not a violation (nothing a key reads),
  // but it may be why the task failed. A write refused in a dependency's
  // outputs is that project's task's work, never a grant here: `tsc -b`
  // under --exclude-dependencies rebuilt its upstream, and the hints named
  // `write: ['../p00/']`.
  const upstream = (args.upstreamOutputs ?? []).map(toRealPath)
  const isUpstream = (p: string | undefined): p is string =>
    p !== undefined && upstream.some((u) => atOrUnder(p, u))
  const upstreamWrites = new Set(
    violations
      .filter((v) => v.hint !== true && v.opened !== 'read' && v.ignorable?.includes('write'))
      .map((v) => v.path)
      .filter(isUpstream),
  )
  let outsideNote: SandboxViolation | undefined
  if (exitCode !== 0) {
    const refused = refusedWritesOutside(recorded, {
      within: args.reportWithin,
      linked: args.reportLinked,
      config: args.config,
      skip: [taskTmpRoot(), ...srtDefaultWritePaths()],
    })
    for (const p of refused.filter(isUpstream)) upstreamWrites.add(p)
    const outside = refused.filter((p) => !isUpstream(p))
    if (outside.length > 0) {
      const made = new Set(
        recorded.filter((v) => /^mkdir(?:at)?\(/.test(v.line)).map((v) => v.path),
      )
      outsideNote = outsideWritesHint(outside, made, baselines.denyRead, args.reportWithin)
      violations.push(outsideNote)
    }
    const exists = grantExistsHint(
      errTail.text().split('\n').slice(-64),
      args.config.allowWrite,
      args.cwd,
      args.reportWithin,
    )
    if (exists !== undefined) violations.push(exists)
    if (process.platform === 'linux') {
      const removed = grantRemovalHint(
        // Playwright says it on stdout, removing its own outputDir: its
        // tail, read on a failure only, as `statedHiddenHint` reads it.
        [
          ...signs.readOnlyLines,
          ...outTail
            .text()
            .split('\n')
            .filter((l) => READ_ONLY_FS.test(l))
            .slice(-64),
        ],
        bindableWrites(args.config.allowWrite),
        args.cwd,
        args.reportWithin,
      )
      if (removed !== undefined) violations.push(removed)
      const hidden = hiddenUnderGrantHint(
        [
          ...signs.readOnlyLines,
          ...outTail
            .text()
            .split('\n')
            .filter((l) => READ_ONLY_FS.test(l))
            .slice(-64),
        ],
        bindableWrites(args.config.allowWrite),
        baselines.denyRead,
      )
      if (hidden !== undefined) violations.push(hidden)
    }
  }
  if (upstreamWrites.size > 0)
    violations.push(upstreamWritesHint([...upstreamWrites], args.reportWithin))

  // The one denial macOS never logs: with the cwd outside every read
  // grant the process dies before macOS logs anything, and the child
  // reports what it likes (`bun test`: `An unknown error occurred`). Not a
  // guess: the cwd lying outside every allowRead prefix is a fact of the
  // resolved baselines. Added only when the task already failed with
  // nothing to show.
  if (exitCode !== 0 && violations.length === 0 && !readableUnder(args.cwd, grantedRead)) {
    violations.push({
      timestamp: new Date(),
      hint: true,
      line:
        `vx: this sandbox grants no read access to the task's own working directory ` +
        `(${args.cwd}), so a command that reads or lists it fails with whatever error it ` +
        `reports for that — macOS logs no violation record. Add ` +
        "`sandbox: { allow: { read: ['.'] } }`.",
    })
  }

  if (exitCode !== 0) {
    const hidden = hiddenReadsOutside(recorded, {
      within: args.reportWithin,
      linked: args.reportLinked,
      config: args.config,
      skip: [taskTmpRoot()],
    })
    const hiddenNote =
      hidden.length > 0
        ? hiddenReadsHint(hidden, baselines.denyRead, args.reportWithin, keyOf(args))
        : undefined
    if (hiddenNote !== undefined) violations.push(hiddenNote)
    const git = signs.gitNoRepo
      ? hiddenGitHint(args.cwd, grantedRead, baselines.denyRead, args.reportWithin, keyOf(args))
      : undefined
    if (git !== undefined && !hidden.some((p) => atOrUnder(p, git.dir))) violations.push(git.hint)
    if (process.platform === 'linux') {
      // tsc prints its errors on stdout.
      const named = statedHiddenHint(
        `${outTail.text()}\n${errTail.text()}`
          .split('\n')
          .filter((l) => NOT_FOUND.test(l))
          .slice(-64),
        args.cwd,
        // What the hermetic wall lets through is readable: `/usr/bin/env`
        // ran, then named itself beside the tool it could not find.
        [...grantedRead, ...args.config.allowWrite, ...hermeticAllow],
        args.config.allowRead,
        baselines.denyRead,
        args.reportWithin,
        // `recorded`, not only what is reported: a traced denial an `ignore`
        // entry silenced was asked for, and naming it here undid the entry.
        [
          ...[...recorded, ...violations].map((v) => v.path),
          ...hidden,
          ...(git === undefined ? [] : [git.dir]),
        ],
        keyOf(args),
        hermetic,
      )
      if (named !== undefined) violations.push(named)
      const refused = refusedLoopbackHint(
        `${outTail.text()}\n${errTail.text()}`.split('\n').slice(-64),
        [...loopbackPorts(args.config.network), ...bridgedPorts(args.config)],
      )
      if (refused !== undefined) violations.push(refused)
      const lookedUp = selfLookupHint(
        `${outTail.text()}\n${errTail.text()}`.split('\n').slice(-64),
        args.config.network,
      )
      if (lookedUp !== undefined) violations.push(lookedUp)
      if (args.config.unixSockets === undefined) {
        const unix = refusedUnixSocketHint(
          `${outTail.text()}\n${errTail.text()}`.split('\n').slice(-64),
          args.command,
        )
        if (unix !== undefined) violations.push(unix)
      }
      // Last, and only when nothing else was said (or, below, beside reads
      // refused in the cwd): a grant inside the cwd lists it (bwrap builds
      // the path to a bind), but only that grant, so `bun test` and Vitest
      // scan it, find no test file, and fail with no read to report. Vitest
      // under `sandbox: {}` reported one read (package.json), and only the
      // run after its grant said the cwd lists empty.
      const cwd = toRealPath(args.cwd)
      // A grant cut around the walls (a root's `read: ['.']`) covers the cwd.
      const granted = [...grantedRead, ...(args.config.walled?.reads ?? [])].map(toRealPath)
      // Only where the sandbox declares no read in the cwd (`sandbox: {}`):
      // one with a grant there reads by name (`cat < banner.txt`), and its
      // one line says all.
      const declaresNone = !args.config.allowRead.some((g) =>
        atOrUnder(toRealPath(path.resolve(args.cwd, g)), cwd),
      )
      const readInCwd = (v: SandboxViolation): boolean =>
        v.hint !== true &&
        // An `openat` says which it asked for; another call (Vitest's
        // `access`) only which lists may silence it.
        (v.opened === undefined ? v.ignorable?.includes('read') === true : v.opened === 'read') &&
        v.path !== undefined &&
        atOrUnder(toRealPath(v.path), cwd)
      // Other notes may stand beside them: Vitest's walk up for a
      // package.json drew the one on paths hidden outside the project.
      // So may writes in the cwd: `vite build` was named its package.json
      // read and its node_modules/.vite lock, and with both granted failed
      // on an untraced stat of index.html, with no note.
      const inCwd = (v: SandboxViolation): boolean =>
        v.path !== undefined && atOrUnder(toRealPath(v.path), cwd)
      const besideReads =
        declaresNone &&
        violations.some(readInCwd) &&
        violations.every((v) => v.hint === true || inCwd(v))
      // Nor does a write refused outside the project (`biome lint`'s
      // ~/.cache/biome, which it survives) say why `src` stat-ed missing,
      // nor a read hidden there: Vitest, its package.json granted, walked
      // up for the root's and found no test file in the cwd.
      const said = violations.filter((v) => v !== outsideNote && v !== hiddenNote).length > 0
      if ((!said || besideReads) && !granted.some((g) => atOrUnder(cwd, g))) {
        const inside = [
          ...new Set(
            granted
              // A baseline the host lacks (no node_modules) is bound to nothing.
              .filter((g) => g !== cwd && atOrUnder(g, cwd) && statOrAbsent(g) !== undefined)
              .map((g) => relPosix(cwd, g)),
          ),
        ]
        violations.push({
          timestamp: new Date(),
          hint: true,
          line:
            inside.length === 0
              ? `vx: this sandbox grants no read of the task's own working directory (${args.cwd}) ` +
                'or of anything inside it, so the command sees it empty, and no violation names that. ' +
                "Grant what it reads, or the directory: `sandbox: { allow: { read: ['.'] } }`."
              : `vx: this sandbox grants no read of the task's own working directory (${args.cwd}), ` +
                `only of ${inside.length > 4 ? `${inside.slice(0, 4).join(', ')}, …` : inside.join(', ')} inside it, ` +
                'so a command that lists it (a test runner looking for its files) sees nothing else, ' +
                'and no violation names that. Grant what it lists, or the directory: ' +
                "`sandbox: { allow: { read: ['.'] } }`.",
        })
      }
    }
  }

  // A pass in a cwd the sandbox lists empty: `node --test` under
  // `sandbox: {}` found no test file, exited 0, and the hollow pass was
  // saved under a key folding files it never saw. Only a task with inputs
  // (`keyRoot`) and no read declared in its cwd.
  if (exitCode === 0 && violations.length === 0 && args.keyRoot !== undefined) {
    const cwd = toRealPath(args.cwd)
    const granted = [...grantedRead, ...(args.config.walled?.reads ?? [])].map(toRealPath)
    const declaresNone = !args.config.allowRead.some((g) =>
      atOrUnder(toRealPath(path.resolve(args.cwd, g)), cwd),
    )
    if (declaresNone && !granted.some((g) => atOrUnder(cwd, g)))
      violations.push({
        timestamp: new Date(),
        hint: true,
        line:
          `vx: the task passed while this sandbox granted no read of its own working directory ` +
          `(${args.cwd}): it saw that directory empty, so a test runner finds no test file and ` +
          "passes. If it reads its project, grant it: `sandbox: { allow: { read: ['.'] } }`.",
      })
  }

  // A pass that looked for a workspace file the wall hid: Prettier in a
  // project found no root `.prettierrc`, checked on its defaults, and the
  // pass was saved; plain, it failed. Only a task with inputs, and only
  // files in the workspace: outside it the wall hides credentials alone. A
  // walled path (`.git`) has no grant to give, and a directory's grant
  // would key all of it.
  if (exitCode === 0 && args.keyRoot !== undefined) {
    const root = toRealPath(args.keyRoot)
    const walls = baselines.denyRead.map(toRealPath)
    const hidden = hiddenReadsOutside(recorded, {
      within: args.reportWithin,
      linked: args.reportLinked,
      config: args.config,
      skip: [taskTmpRoot()],
    }).filter(
      (p) =>
        atOrUnder(p, root) &&
        !walls.some((w) => atOrUnder(p, w) && !atOrUnder(root, w)) &&
        // A dependency that probed `.env` and swallowed the miss must not be
        // told how to reach it (fix.ts, Security 2026-10-12).
        !isCredential(p, []) &&
        statOrAbsent(p)?.isFile() === true,
    )
    if (hidden.length > 0)
      violations.push(hiddenReadsHint(hidden, baselines.denyRead, args.reportWithin, keyOf(args)))
  }
}

/**
 * The hint for writes refused outside the project, a few paths named, and
 * a grant for each: a sandboxed `go build` on a fresh home was refused its
 * telemetry file and then `mkdir ~/.cache`, and the hint granted only the
 * first one's directory, which left the build failing (2026-11-11).
 * `made` holds the paths a refused `mkdir` named: the directory itself is
 * the grant, not its parent.
 */
export function outsideWritesHint(
  paths: readonly string[],
  made: ReadonlySet<string | undefined>,
  walled: readonly string[],
  within: string,
): SandboxViolation {
  const shown = paths.slice(0, 5).join(', ')
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  const refused =
    `vx: the sandbox refused writes outside the project, which are not reported as ` +
    `violations: ${shown}${more}.`
  const home = toRealPath(os.homedir())
  const walls = walled.map(toRealPath)
  // Granting a system temp directory opens it to every write of the task;
  // the task already has a temp directory of its own. A workspace kept
  // under one is the workspace, and its directory is the grant.
  // A home kept under one (a CI container's, an agent's) is home: a tool
  // writes its store there whatever $TMPDIR says.
  const temps = hostTempRoots()
  const inHome = (p: string): boolean => atOrUnder(p, home) && !temps.includes(home)
  const scratchTemp = (p: string): boolean =>
    temps.some((t) => atOrUnder(p, t)) && !walls.some((w) => atOrUnder(p, w)) && !inHome(p)
  const isDir = (p: string): boolean => made.has(p) || statOrAbsent(p)?.isDirectory() === true
  // A tool's cache under `~/.cache` is its own directory there: `go build`
  // writes `~/.cache/go-build/ab/<hash>-d`, and `ab/` alone failed the next
  // build on another subdirectory.
  const homeCache = path.join(home, '.cache')
  const toolCache = (p: string): string | undefined => {
    if (!atOrUnder(p, homeCache) || p === homeCache) return undefined
    const tool = p.slice(homeCache.length + 1).split('/')[0]
    return `${homeCache}/${tool}`
  }
  // Never home or above it: a tool's own `~/.cache` (or `~/.npmrc`) is the grant.
  // Nor a directory holding the project: a task writing `../shared.txt`
  // was told to grant `../`, every sibling project writable.
  const project = toRealPath(within)
  const grantOf = (p: string): string => {
    const cache = toolCache(p)
    if (cache !== undefined && (cache !== p || isDir(p))) return `${cache}/`
    const dir = path.dirname(p)
    return isDir(p) ? `${p}/` : atOrUnder(home, dir) || atOrUnder(project, dir) ? p : `${dir}/`
  }
  const grants = [...new Set(paths.filter((p) => !scratchTemp(p)).map(grantOf))].filter(
    (g, _, all) =>
      !all.some(
        (o) => o !== g && o.endsWith('/') && atOrUnder(g.replace(/\/$/, ''), o.slice(0, -1)),
      ),
  )
  const temp = paths.some(scratchTemp)
    ? ` The task has its own temp directory, empty at its start: write under ` +
      `$TMPDIR (os.tmpdir() in Node and Bun) instead of a fixed path.`
    : ''
  const spelled = grants.slice(0, 3).map((g) => {
    const s = grantSpelling(g.endsWith('/') ? g.slice(0, -1) : g, walled, within)
    return jsString(g.endsWith('/') && !s.endsWith('/') ? `${s}/` : s)
  })
  const one = grants.length === 1
  const dirs = grants.every((g) => g.endsWith('/'))
  const what = dirs ? (one ? 'its directory' : 'their directories') : one ? 'it' : 'them'
  const line =
    grants.length === 0
      ? `${refused}${temp}`
      : `${refused} If the task needs ${one ? 'one' : 'them'}, grant ${what}, e.g. ` +
        `\`allow: { write: [${spelled.join(', ')}] }\`.${temp}`
  return { timestamp: new Date(), hint: true, line }
}

/**
 * The note for writes refused in a dependency's declared outputs: that
 * project's own task writes them, so the remedy is to run it, or to keep
 * this task from rebuilding it, never a grant to write there.
 */
function upstreamWritesHint(paths: readonly string[], within: string): SandboxViolation {
  const real = toRealPath(within)
  const shown = paths
    .slice(0, 5)
    .map((p) => path.relative(real, p))
    .join(', ')
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task tried to write a dependency's declared outputs (${shown}${more}), which that ` +
      `project's own task writes. Run it with its dependencies (drop --exclude-dependencies), ` +
      `or keep the task from rebuilding them (\`tsc -p\`, not \`tsc -b\`); a write grant there ` +
      `is not the fix.`,
  }
}

/**
 * Linux: a directory write grant is a bind mount, and a mount point cannot
 * be removed or renamed, so `rm -rf dist` empties it and then fails with
 * "Read-only file system" (EBUSY under a writable parent). Binding the
 * parent instead would let the task write beside the grant, so the
 * removal stays refused; a failure whose stderr, or stdout's tail, names
 * a grant on such an error line gets the spelling that works.
 */
function grantRemovalHint(
  lines: readonly string[],
  roots: readonly string[],
  cwd: string,
  within: string,
): SandboxViolation | undefined {
  const named = grantsNamed(lines, roots, cwd)
  if (named.length === 0) return undefined
  const grants = named.map((r) => `'${path.relative(within, r) || '.'}/'`).join(', ')
  const contents = path.relative(cwd, named[0]!) || '.'
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the write grant ${grants} is mounted in place on Linux: the task may empty it ` +
      `but not remove or rename it ("Read-only file system"). Remove its contents ` +
      `instead, e.g. \`rm -rf ${contents}/*\`, and give a tool that removes its own ` +
      `output directory one inside it (Playwright: \`--output ${contents}/run\`).`,
  }
}

/** The grants among `roots` an error line names, by path or as `cwd` spells it. */
function grantsNamed(lines: readonly string[], roots: readonly string[], cwd: string): string[] {
  if (lines.length === 0) return []
  return roots.filter((root) => {
    const rel = path.relative(cwd, root)
    const spellings = rel === '' ? [root] : [root, rel]
    return spellings.some((s) => {
      const re = new RegExp(`(^|[\\s'"\`(])(\\./)?${RegExp.escape(s)}/?($|[\\s'"\`:,)])`)
      return lines.some((l) => re.test(l))
    })
  })
}

/**
 * A directory write grant is there when the task starts (vx makes one that
 * names nothing, so the sandbox can mount it), so a plain `mkdir w` under
 * `write: ['w/']`, the grant the fix line names for it, failed "File
 * exists" with no denial to report. A failure whose stderr names a
 * directory grant on such a line gets `mkdir -p`.
 */
export function grantExistsHint(
  lines: readonly string[],
  grants: readonly string[],
  cwd: string,
  within: string,
): SandboxViolation | undefined {
  const dirs = grants.filter((g) => statOrAbsent(g)?.isDirectory() === true)
  const named = grantsNamed(
    lines.filter((l) => /File exists/.test(l)),
    dirs,
    cwd,
  )
  if (named.length === 0) return undefined
  const grant = named.map((r) => `'${path.relative(within, r) || '.'}/'`).join(', ')
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the write grant ${grant} is a directory when the task starts (vx makes it, so the ` +
      `sandbox can mount it), so a plain \`mkdir\` of it meets "File exists". Use ` +
      `\`mkdir -p ${path.relative(cwd, named[0]!) || '.'}\`.`,
  }
}

/**
 * Linux: a path the sandbox hides inside a write grant (a credential store,
 * `~/.expo/state.json` under `write: ['~/.expo/']`) is masked by a mount, so
 * a tool that writes it by rename fails with "resource busy", the grant
 * looking whole. A failure whose output names one gets the grant that
 * opens it: by name, as a store is granted.
 */
function hiddenUnderGrantHint(
  lines: readonly string[],
  roots: readonly string[],
  denied: readonly string[],
): SandboxViolation | undefined {
  if (lines.length === 0) return undefined
  const named = denied.filter(
    (d) =>
      roots.some((r) => d !== r && atOrUnder(d, r)) &&
      lines.some((l) => new RegExp(`(^|[\\s'"\`(])${RegExp.escape(d)}($|[\\s'"\`:,)])`).test(l)),
  )
  if (named.length === 0) return undefined
  const home = toRealPath(os.homedir())
  const spelled = named.map((d) => `'${atOrUnder(d, home) ? `~/${path.relative(home, d)}` : d}'`)
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: ${spelled.join(', ')} ${named.length === 1 ? 'lies' : 'lie'} inside a write grant, but the sandbox hides ` +
      `${named.length === 1 ? 'it' : 'them'} (a credential store), so the task can neither read ` +
      `nor replace ${named.length === 1 ? 'it' : 'them'} ("resource busy"). If the task must, grant ` +
      `${named.length === 1 ? 'it' : 'them'} by name: \`allow: { write: [${spelled.join(', ')}] }\`.`,
  }
}

/** An output line that may say a removal of a write grant was refused (`grantRemovalHint`). */
export const READ_ONLY_FS = /Read-only file system|EROFS|EBUSY|resource busy/i

/**
 * git's word, on stderr, for a discovery that found no `.git`. A worktree's
 * `.git` file naming walled data reads `gitfile does not point to a valid
 * repository` on git 2.5x (CI 2026-11-25).
 */
export const GIT_NO_REPO = /not a git repository|gitfile does not point to a valid repository/i

/**
 * The hint for git finding no repository because the sandbox hid `.git`.
 * git probes it by `stat` alone, which strace does not stop on
 * (`TRACED_CALLS`: a stop per stat cost every sandboxed task), so no
 * record names it; git's own words (`GIT_NO_REPO`) do, and a failed task
 * that said them is the only one looked at. The `.git`
 * nearest the cwd is the one git looked for. Grantable only where its
 * directory is a deny anchor the task stands in (the workspace root); one
 * outside the workspace, or a worktree's `.git` file, whose data lies
 * outside, is walled on purpose.
 */
function hiddenGitHint(
  cwd: string,
  granted: readonly string[],
  walled: readonly string[],
  within: string,
  key: KeyScope | undefined,
): { dir: string; hint: SandboxViolation } | undefined {
  let dir = toRealPath(cwd)
  let st = lstatOrAbsent(path.join(dir, '.git'))
  while (st === undefined && path.dirname(dir) !== dir) {
    dir = path.dirname(dir)
    st = lstatOrAbsent(path.join(dir, '.git'))
  }
  const git = path.join(dir, '.git')
  // A worktree's `.git` file granted is still no repository: the data it
  // names is walled.
  if (st === undefined || (st.isDirectory() && readableUnder(git, granted))) return undefined
  // A submodule's `.git` file names its data under the outer repository's
  // `.git/modules/`, inside the workspace: grantable, where it was told
  // "outside the workspace" and given no grant.
  const data = st.isDirectory() ? git : submoduleGitDir(dir, git)
  if (data !== undefined && data !== git && readableUnder(data, granted)) return undefined
  const said = `vx: git found no repository: the sandbox hides ${git}, and its probe is not reported.`
  const grantable =
    data !== undefined &&
    walled.some((w) =>
      data === git ? toRealPath(w) === dir : atOrUnder(data, path.join(toRealPath(w), '.git')),
    )
  return {
    dir: git,
    hint: {
      timestamp: new Date(),
      hint: true,
      line: grantable
        ? `${said} Grant it: \`allow: { read: [${jsString(path.relative(toRealPath(within), data))}] }\`${key === undefined ? '' : GIT_KEY}.`
        : `${said} Its data lies outside the workspace, walled on purpose, so vx suggests no grant.`,
    },
  }
}

/**
 * The repository a `.git` file names, real, when it is a whole one (a
 * submodule's); undefined for a worktree's, whose objects lie in the common
 * dir it names, or a file that names nothing readable.
 */
function submoduleGitDir(dir: string, gitFile: string): string | undefined {
  let named: string
  try {
    const m = /^gitdir: (.+)$/m.exec(readFileSync(gitFile, 'utf8'))
    if (m === null) return undefined
    named = realpathSync(path.resolve(dir, m[1]!.trim()))
  } catch {
    return undefined
  }
  return lstatOrAbsent(path.join(named, 'commondir')) === undefined ? named : undefined
}

/**
 * An output line saying a connection was refused (Node's `ECONNREFUSED`,
 * a browser's `ERR_CONNECTION_REFUSED`, curl's "Couldn't connect" or,
 * since 8.7, "Could not connect"), and the loopback ports it names
 * (`refusedLoopbackHint`).
 */
const REFUSED =
  /ECONNREFUSED|ERR_CONNECTION_REFUSED|Connection refused|Could(?:n't| not) connect to server/i

const LOOPBACK_PORT = /(?:localhost|127\.0\.0\.1|\[::1\]|::1)(?::| port )(\d{1,5})\b/gi

/**
 * The hint for a failed task refused on a loopback port a process on the
 * host listens on. On Linux a sandboxed task has a loopback of its own, so
 * a client dialling a dependency's port there got a bare `ECONNREFUSED`
 * and no word of the grant that relays it (2026-11-12). Only a port the
 * host listens on, on loopback or every address, and one not granted
 * already (`granted`: the task's `network` ports and its own `localBinding`).
 */
function refusedLoopbackHint(
  lines: readonly string[],
  granted: readonly number[],
): SandboxViolation | undefined {
  const named = new Set<number>()
  for (const line of lines) {
    if (!REFUSED.test(line)) continue
    for (const m of line.matchAll(LOOPBACK_PORT)) {
      const port = Number(m[1])
      if (port > 0 && port < 65536 && !granted.includes(port)) named.add(port)
    }
  }
  if (named.size === 0 || !procfsIsOwn()) return undefined
  const listening = hostLoopbackListeners()
  const ports = [...named].filter((p) => listening.has(p))
  if (ports.length === 0) return undefined
  const grants = ports.map((p) => `'localhost:${p}'`).join(', ')
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task was refused on localhost port${ports.length === 1 ? '' : 's'} ` +
      `${ports.join(', ')}, which a process on this machine listens on: a sandboxed task has ` +
      `a loopback of its own. Grant ${ports.length === 1 ? 'it' : 'them'}: ` +
      `\`allow: { network: [${grants}] }\`.`,
  }
}

/** Node's refusal of a name it looked up itself, and the name. */
const SELF_LOOKUP = /\bgetaddrinfo (EAI_AGAIN|ENOTFOUND) ([A-Za-z0-9.-]+)/

/**
 * A sandboxed task resolves no names: it reaches a host only through the
 * proxy in HTTPS_PROXY, which Node's fetch and https ignore unless
 * NODE_USE_ENV_PROXY=1. A Node client of a granted host failed
 * `getaddrinfo EAI_AGAIN <host>`, with no request for the proxy to refuse
 * and so no violation. Names the variable, and the grant when no entry of
 * `network` covers the host.
 */
function selfLookupHint(
  lines: readonly string[],
  network: true | readonly string[] | undefined,
): SandboxViolation | undefined {
  const m = lines.map((l) => SELF_LOOKUP.exec(l)).find((x) => x !== null)
  if (m === undefined || m === null) return undefined
  const host = m[2]!.replace(/\.$/, '').toLowerCase()
  const covered =
    network === true ||
    (network ?? []).some((entry) => {
      const pattern = entry.replace(/:\d+$/, '').toLowerCase()
      return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern
    })
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task looked up ${host} itself (getaddrinfo ${m[1]}): a sandboxed task resolves ` +
      'no names and reaches a host only through the proxy vx puts in HTTPS_PROXY. ' +
      "Node's fetch and https skip it unless NODE_USE_ENV_PROXY=1 (Node 22.21+, 24.5+): " +
      "`exec: { env: { define: { NODE_USE_ENV_PROXY: '1' } } }`. Node 22 then prints an " +
      'experimental warning at start; Node 24 does not.' +
      (covered ? '' : ` It also needs the host: \`allow: { network: ['${host}'] }\`.`),
  }
}

/**
 * Linux blocks `socket(AF_UNIX)` unless `allow.unixSockets` grants it, and
 * the block is traced nowhere: the task's client says `Operation not
 * permitted` (socat `socket(1, 1, 0)`, Docker `dial unix …: socket`,
 * Python `PermissionError` under `socket.py`), and the one hint left was
 * the working directory's, which changed nothing. Named only when the
 * output pairs that refusal with a socket; the path, when the client names
 * one, is the grant (Linux allows any path once one is granted), else one
 * the command connects to (`UNIX-CONNECT:<path>`, `unix://<path>`): the
 * block refuses `socket()`, before any path reaches a trace. With none, it
 * says how to find it. Either way it says that on Linux any grant admits
 * every socket, docker.sock included, which is root on the host.
 */
function refusedUnixSocketHint(
  lines: readonly string[],
  command: string,
): SandboxViolation | undefined {
  const at = lines.findIndex((l, i) => {
    if (!/operation not permitted/i.test(l)) return false
    const near = lines.slice(Math.max(0, i - 3), i + 1).join('\n')
    return /\bsocket\b|AF_UNIX|UNIX-CONNECT|dial unix/i.test(near)
  })
  if (at < 0) return undefined
  const sock =
    lines
      .slice(Math.max(0, at - 3), at + 1)
      .join('\n')
      .match(/(?:unix|UNIX-CONNECT:|connect\(')\s*(\/[^\s:'"),]+)/i)?.[1] ??
    command.match(/(?:\bUNIX-(?:CONNECT|CLIENT|SENDTO):|\bunix:\/\/)(\/[^\s:'"),]+)/i)?.[1]
  return {
    timestamp: new Date(),
    hint: true,
    line:
      'vx: the task was refused a unix socket: this sandbox blocks them unless granted. ' +
      (sock !== undefined
        ? `If it needs one, grant it: \`allow: { unixSockets: [${JSON.stringify(sock)}] }\`. `
        : "If it needs one, grant its path: `allow: { unixSockets: ['<socket path>'] }`; the " +
          'client names it (DOCKER_HOST, SSH_AUTH_SOCK, a database URL), and `ss -xl` lists the ' +
          'listening ones. ') +
      'On Linux any grant opens every unix socket, docker.sock included, which is root on ' +
      'this machine: grant one only to a command you trust with that.',
  }
}

/** The TCP ports the host listens on at a loopback address or every address. */
function hostLoopbackListeners(): Set<number> {
  const reachable = new Set([
    '0100007F',
    '00000000',
    '00000000000000000000000001000000',
    '00000000000000000000000000000000',
    '0000000000000000FFFF00000100007F',
  ])
  const ports = new Set<number>()
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let table: string
    try {
      table = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of table.split('\n')) {
      const f = line.trim().split(/\s+/)
      if (f[3] !== '0A' || f[1] === undefined) continue
      const [addr, port] = f[1].split(':')
      if (reachable.has(addr!)) ports.add(Number.parseInt(port!, 16))
    }
  }
  return ports
}

/** An output line that may name a file its tool found missing (`statedHiddenHint`). */
const NOT_FOUND =
  /does not exist|not found|no such file|cannot find|can't find|could not find|(?:could not|cannot|can't|failed to) resolve|no makefile found|no rule to make target|ENOENT|missing/i

/**
 * What an import with no extension (`../../vitest.shared`) names: a
 * bundler resolves it by stat, untraced, and says only the specifier.
 */
const IMPORT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']

/** The file a relative or absolute specifier names on the host, the specifier's own path first. */
function hostFileOf(abs: string, word: string): string | undefined {
  if (lstatOrAbsent(abs)) return abs
  if (!/^(?:\.{1,2})?\//.test(word)) return undefined
  for (const base of [abs, path.join(abs, 'index')])
    for (const ext of IMPORT_EXTENSIONS) if (lstatOrAbsent(base + ext)) return base + ext
  return undefined
}

/** The names GNU make looks for, in its order. */
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile']

/**
 * The hint for a failed task whose last output calls missing a path the
 * sandbox hides and the host has. A tool that stats before it opens (tsc's
 * `-p tsconfig.json`: "TS5058: The specified path does not exist") leaves
 * no record where its stat is not observed (strace's `TRACED_CALLS` has no
 * stat; the observer lets an lstat through), so the task failed with no
 * violation and no fix. Each word of those lines
 * is asked of the host only on a failure; one already named is skipped.
 */
function statedHiddenHint(
  lines: readonly string[],
  cwd: string,
  granted: readonly string[],
  declared: readonly string[],
  walled: readonly string[],
  within: string,
  named: readonly (string | undefined)[],
  key: KeyScope | undefined,
  hermetic: readonly string[],
): SandboxViolation | undefined {
  const deny = walled.map(toRealPath)
  const hides = [...deny, ...hermetic.map(toRealPath)]
  const grants = granted.map(toRealPath)
  const seen = new Set<string>()
  const found: string[] = []
  for (const line of lines) {
    const words = line.split(/[\s'"`,:()]+/)
    // make names no file when it found none: the ones it looks for.
    if (/no makefile found/i.test(line)) words.push(...MAKEFILES)
    for (const word of words) {
      const w = word.replace(/\.+$/, '')
      if (w === '' || w.startsWith('-') || w.length > 4096) continue
      const asked = path.resolve(cwd, w)
      if (seen.has(asked)) continue
      seen.add(asked)
      const abs = hostFileOf(asked, w)
      if (abs === undefined) continue
      const target = toRealPath(abs)
      // A granted target behind a link the sandbox does not hold is hidden
      // all the same: the grant is the directory holding the link.
      const via = target === abs ? undefined : hiddenLink(abs, target, new Set(grants), hides)
      const real = via ?? target
      // A directory holding a grant is listable (bwrap builds the path to
      // the bind): cargo names its cwd in "could not find `Cargo.toml`".
      if (
        via === undefined &&
        (!hides.some((d) => atOrUnder(real, d)) || readableUnder(real, grants))
      )
        continue
      if (named.some((n) => n !== undefined && atOrUnder(real, n))) continue
      if (!found.includes(real)) found.push(real)
    }
  }
  if (found.length === 0) return undefined
  const project = toRealPath(within)
  const grantable = found.find((p) => !deny.some((w) => atOrUnder(p, w) && !atOrUnder(project, w)))
  // A sandbox that declares no read in its project (`sandbox: {}`) hides
  // every file there: one grant per failure is a round per file.
  const whole =
    grantable !== undefined &&
    grantable !== project &&
    atOrUnder(grantable, project) &&
    !declared.some((g) => atOrUnder(toRealPath(g), project))
      ? " (or its whole project, `read: ['.']`)"
      : ''
  const leaving = leavingLinks(grantable, within, deny, key)
  const said =
    `vx: the task failed naming paths the sandbox hides that exist on this machine: ` +
    `${found.slice(0, 5).join(', ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}. ` +
    `Not every stat is traced on Linux, so no violation names them.`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      grantable === undefined
        ? `${said} They are walled on purpose, so vx suggests no grant for them.`
        : `${said} If the task reads one, grant it, e.g. ` +
          `\`allow: { read: [${grantsOf(grantable, leaving, walled, within)}] }\`${whole}` +
          `${keyEntryHint(grantable, within, key, leaving)}.`,
  }
}

/**
 * The links in a hidden directory of the project that leave it, each
 * with its target, as the hint grants and keys them: a target in the
 * workspace, not holding the project, and not walled.
 */
function leavingLinks(
  grantable: string | undefined,
  within: string,
  deny: readonly string[],
  key: KeyScope | undefined,
): Array<[link: string, target: string]> {
  if (grantable === undefined) return []
  const project = toRealPath(within)
  if (grantable === project || !atOrUnder(grantable, project)) return []
  if (statOrAbsent(grantable)?.isDirectory() !== true) return []
  const root = key === undefined ? undefined : toRealPath(key.root)
  const nested = (key?.nested ?? []).map(toRealPath)
  return linksLeaving(grantable, project, nested).filter(
    ([, t]) =>
      !atOrUnder(project, t) &&
      (root === undefined || atOrUnder(t, root)) &&
      !deny.some((w) => atOrUnder(t, w) && !atOrUnder(project, w)),
  )
}

/** The read grants a hint names: the path, then each leaving link's target, which bwrap does not follow into. */
function grantsOf(
  p: string,
  leaving: ReadonlyArray<[string, string]>,
  walled: readonly string[],
  within: string,
): string {
  return [p, ...leaving.map(([, t]) => t)]
    .map((g) => jsString(grantSpelling(g, walled, within)))
    .join(', ')
}

/** A cached task's key scope: the workspace root, and the projects nested in its own. */
interface KeyScope {
  root: string
  nested: readonly string[]
}

const keyOf = (args: Pick<SandboxedRunArgs, 'keyRoot' | 'keyNested'>): KeyScope | undefined =>
  args.keyRoot === undefined ? undefined : { root: args.keyRoot, nested: args.keyNested ?? [] }

/**
 * For a cached task (`key`), the input entry that keys a path a hint
 * grants: the grant alone, applied as given, read it unkeyed, and an edit
 * there replayed the old bytes (`replace … => ../golib` in a cached `go
 * build`). The project's own `inputs.files` in it, else
 * `inputs.workspaceFiles`, which a path in a nested project takes too:
 * `vx lock` refuses a `files` glob into one. A directory whole. Nothing
 * outside the workspace: no glob can name it.
 */
function keyEntryHint(
  p: string,
  within: string,
  key: KeyScope | undefined,
  leaving: ReadonlyArray<[link: string, target: string]> = [],
): string {
  if (key === undefined) return ''
  const root = toRealPath(key.root)
  if (!atOrUnder(p, root)) return ''
  const project = toRealPath(within)
  const own = atOrUnder(p, project) && !key.nested.some((d) => atOrUnder(p, toRealPath(d)))
  const [field, base] = own ? ['files', project] : ['workspaceFiles', root]
  const rel = relPosix(base, p)
  if (rel.split('/').includes('.git')) {
    return GIT_KEY
  }
  const dir = statOrAbsent(p)?.isDirectory() === true
  const glob = rel === '' ? '**' : dir ? `${taskGlobOf(rel)}/**` : taskGlobOf(rel)
  const entries = [jsString(glob)]
  let through = ''
  if (own && dir && leaving.length > 0) {
    // `dir/**` follows a link in it, and a run refuses one into another
    // project (VX_E_NESTED_INPUT): the hint's own entry failed. Each link
    // out of the project is taken back and its target keyed where it lies.
    const targets: string[] = []
    for (const [link, target] of leaving) {
      entries.push(jsString(`!${taskGlobOf(relPosix(project, link))}`))
      const t = relPosix(root, target)
      const tDir = statOrAbsent(target)?.isDirectory() === true
      targets.push(jsString(tDir ? `${taskGlobOf(t)}/**` : taskGlobOf(t)))
    }
    through = `, workspaceFiles: [${targets.join(', ')}]`
  }
  return `, and, if the output depends on it, key it: \`inputs: { ${field}: [${entries.join(', ')}]${through} }\``
}

/**
 * A cached task's key entry for what it reads under .git: `vx lock` refuses
 * a glob there (git never lists it), so a command's answer keys it.
 */
const GIT_KEY =
  ", and, if the output depends on it, key what it reads there: `inputs: { runtime: ['git rev-parse HEAD'] }`"

const WALK_SKIPPED = new Set(['node_modules', '.git', '.vx', '.yarn'])

/** Entries a hint's walk of a directory looks at, at most: it runs on a failure only. */
const LINK_WALK_ENTRIES = 10_000

/**
 * The links under `dir` whose real target lies outside `project` or in a
 * project nested in it, with that target: a walk that never enters a link
 * or `WALK_SKIPPED`, bounded.
 */
function linksLeaving(
  dir: string,
  project: string,
  nested: readonly string[],
): Array<[link: string, target: string]> {
  const found: Array<[string, string]> = []
  const stack = [dir]
  let seen = 0
  while (stack.length > 0 && seen < LINK_WALK_ENTRIES) {
    const at = stack.pop()!
    let names
    try {
      names = readdirSync(at, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of names) {
      if (++seen > LINK_WALK_ENTRIES) break
      const abs = path.join(at, e.name)
      if (e.isDirectory()) {
        // As the run's linked walk skips them (cache/linked-inputs.ts).
        if (!WALK_SKIPPED.has(e.name)) stack.push(abs)
        continue
      }
      if (!e.isSymbolicLink()) continue
      let target: string
      try {
        target = realpathSync(abs)
      } catch {
        continue
      }
      if (!atOrUnder(target, project) || nested.some((n) => atOrUnder(target, n)))
        found.push([abs, target])
    }
  }
  return found.sort((a, b) => (a[0] < b[0] ? -1 : 1))
}

/**
 * A path as a JS string literal a config can take: a quote or a backslash
 * in it is escaped, so the escape in a key entry `\!cfg` survives being pasted.
 */
export const jsString = (p: string): string =>
  p.includes("'") ? JSON.stringify(p) : `'${p.replaceAll('\\', '\\\\')}'`

/** The host's shared temp directories, canonical: what a fixed temp path in a tool names. */
function hostTempRoots(): string[] {
  return [...new Set(['/tmp', '/var/tmp', os.tmpdir()].map(toRealPath))]
}

/**
 * The hint for reads the wall hid outside the project. A path under a
 * deny entry other than the ones holding the project (a credential store
 * or its link's target, vx's own store, the repository's git data outside
 * the workspace) is walled on purpose and never the suggested grant: an
 * agent applies a suggestion as given, and `cat ~/.npmrc` was told to
 * grant `../../home/.npmrc`. For a cached task (`keyRoot`) a grant in the
 * workspace is named for `inputs.workspaceFiles` too: applied alone, an
 * edit there replayed the old bytes.
 */
function hiddenReadsHint(
  paths: readonly string[],
  walled: readonly string[],
  within: string,
  key: KeyScope | undefined,
): SandboxViolation {
  const shown = paths.slice(0, 5).join(', ')
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  const project = toRealPath(within)
  const deny = walled.map(toRealPath)
  const grantable = paths.find((p) => !deny.some((w) => atOrUnder(p, w) && !atOrUnder(project, w)))
  const said =
    `vx: the sandbox hid paths outside the project that exist on this machine, which are ` +
    `not reported as violations: ${shown}${more}.`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      grantable === undefined
        ? `${said} They are walled on purpose, so vx suggests no grant for them.`
        : `${said} If the task reads one, grant it, e.g. ` +
          `\`allow: { read: [${jsString(grantSpelling(grantable, walled, within))}] }\`` +
          `${keyEntryHint(grantable, within, key)}.`,
  }
}

/**
 * A path as a committed config spells its grant: from the project inside
 * the walls (the absolute path holds only on the machine that printed
 * it), `~/…` under home, else absolute.
 */
function grantSpelling(p: string, walled: readonly string[], within: string): string {
  const home = toRealPath(os.homedir())
  return walled.some((w) => atOrUnder(p, toRealPath(w)))
    ? path.relative(toRealPath(within), p) || '.'
    : atOrUnder(p, home)
      ? `~${p.slice(home.length)}`
      : p
}

/**
 * Is `dir` inside a path the sandbox granted for reading? bwrap binds and
 * seatbelt rules are both prefix-based, so a grant covers the subtree.
 */
export function readableUnder(dir: string, granted: readonly string[]): boolean {
  const target = toRealPath(dir)
  return granted.some((p) => {
    const g = toRealPath(p)
    // On Linux a grant INSIDE the cwd makes the cwd listable too: bwrap
    // builds the path to the bind. A root's `read: ['.']` is bound as its
    // children around the walls (`wallOff`), so every failing root task
    // was told its cwd was unreadable while it listed it (B-20). Seatbelt
    // grants no parent, so on macOS the cwd itself must be covered.
    return atOrUnder(target, g) || (process.platform === 'linux' && atOrUnder(g, target))
  })
}
