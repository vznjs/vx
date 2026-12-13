// vx's notes beside a task's denials: what to grant, key or move. Each is
// a `hint`, never a denial of its own.

import { readdirSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { shellQuote, type OutputOwnerOf, type SandboxViolation } from '../exec/index.js'
import { lstatOrAbsent, relPosix, staticPrefix, statOrAbsent, taskGlobOf } from '../util/index.js'
import {
  absolutize,
  atOrUnder,
  homeSpelling,
  isCredential,
  jsString,
  realPathOnce,
  toRealPath,
  wildcardAt,
} from './paths.js'
import { srtDefaultWritePaths } from './deny-scan.js'
import {
  deniedCalls,
  hiddenReadsOutside,
  observedWrites,
  refusedWritesOutside,
} from './violations.js'
import type { SandboxedRunArgs, Ended, Denials, Wrap } from './runtime.js'
import { taskTmpRoot } from './tmp.js'
import { credentialStorePaths, gitDataDirs } from './request.js'
import {
  othersOutputsAt,
  othersOutputsHint,
  unkeyedOutputsHint,
  type OthersOutputs,
} from './fix.js'

/**
 * vx's own notes beside the denials, each a `hint` never counted as one,
 * and all but the upstream note on a failure only, so none can redden a
 * pass. Pushed onto `denials.violations`.
 */
export async function addHints(
  args: SandboxedRunArgs,
  ended: Ended,
  denials: Denials,
  baselines: Wrap['baselines'],
): Promise<void> {
  const { exitCode } = ended
  const { recorded, violations, grantedRead } = denials
  // A write refused past the wall is not a violation (nothing a key reads),
  // but it may be why the task failed. A write refused in a dependency's
  // outputs is that task's work, never a grant here while its glob takes
  // it: `tsc -b` under --exclude-dependencies rebuilt its upstream, and the
  // hints named `write: ['../p00/']`. This task's own files there are
  // granted once a `!` entry takes them out (`upstreamWritesHint`).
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
    let outside = refused.filter((p) => !isUpstream(p))
    // Another task's declared output is its owner's: no grant there
    // (hono's otel kept oidc-auth's `outDir`, `dist/packages/oidc-auth/` at
    // the root; granted, the two tasks wrote one folder).
    let others: OthersOutputs | undefined
    if (outside.length > 0 && args.outputOwners !== undefined) {
      // A note never breaks a run: with no owners known it grants as before.
      const known = await args.outputOwners().catch(() => undefined)
      if (known !== undefined) {
        others = othersOutputsAt(known.owners, args.reportWithin, known.root)
        // A dependency's output stays in the note, granted nothing (below).
        const owned = outside.map((p) => others!.of(p))
        const theirs = outside.filter((_, i) => owned[i] !== undefined && !owned[i]!.dependency)
        outside = outside.filter((_, i) => owned[i] === undefined || owned[i]!.dependency)
        const records = theirs.map((p): SandboxViolation => ({
          line: '',
          timestamp: new Date(),
          path: p,
          ignorable: ['write'],
        }))
        const note = othersOutputsHint(records, args.reportWithin, known.root, known.owners)
        if (note !== undefined) violations.push(note)
      }
    }
    if (outside.length > 0) {
      const made = new Set(
        recorded.filter((v) => /^mkdir(?:at)?\(/.test(v.line)).map((v) => v.path),
      )
      const root = args.keyRoot ?? args.baseDenyRead[0]
      outsideNote = outsideWritesHint(
        outside,
        made,
        baselines.denyRead,
        args.reportWithin,
        others?.reached,
        root === undefined ? [] : gitDataDirs(root),
      )
      violations.push(outsideNote)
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
      hidden.length > 0 ? await hiddenReadsNotes(hidden, args, baselines.denyRead) : undefined
    if (hiddenNote !== undefined) violations.push(...hiddenNote)
    let cwdNoted = false
    if (process.platform === 'linux') {
      // Last, and only when nothing else was said (or, below, beside reads
      // refused in the cwd): a grant inside the cwd lists it (bwrap builds
      // the path to a bind), but only that grant, so `bun test` and Vitest
      // scan it, find no test file, and fail with no read to report. Vitest
      // under `sandbox: {}` reported one read (package.json), and only the
      // run after its grant said the cwd lists empty.
      const cwd = toRealPath(args.cwd)
      // A grant cut around the walls (a root's `read: ['.']`) covers the cwd,
      // and so does a write grant: its bind reads too (`write: ['.']`).
      const granted = [
        ...grantedRead,
        ...(args.config.walled?.reads ?? []),
        ...args.config.allowWrite,
      ].map(toRealPath)
      // Only where the sandbox declares no read in the cwd (`sandbox: {}`):
      // one with a grant there reads by name (`cat < banner.txt`), and its
      // one line says all.
      const declaresNone = ![...args.config.allowRead, ...(args.config.globEntries ?? [])].some(
        (g) => atOrUnder(toRealPath(path.resolve(args.cwd, g)), cwd),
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
      const said =
        violations.filter((v) => v !== outsideNote && !(hiddenNote ?? []).includes(v)).length > 0
      if ((!said || besideReads) && !granted.some((g) => atOrUnder(cwd, g))) {
        const inside = [
          ...new Set(
            granted
              // A baseline the host lacks (no node_modules) is bound to nothing.
              .filter((g) => g !== cwd && atOrUnder(g, cwd) && statOrAbsent(g) !== undefined)
              .map((g) => relPosix(cwd, g)),
          ),
        ]
        cwdNoted = true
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
      const partial = listedInPart(denials.listed, {
        granted: [...grantedRead, ...(args.config.walled?.reads ?? []), ...args.config.allowWrite],
        walls: [...baselines.denyRead, ...(args.config.walled?.walls ?? [])],
        within: args.reportWithin,
        // The cwd note above says it for the cwd.
        skip: cwdNoted ? [args.cwd] : [],
        named: hidden,
      })
      if (partial.length > 0)
        violations.push(
          listedInPartHint(
            partial,
            args.reportWithin,
            // The wall anchors at the workspace root, first (request.ts).
            args.keyRoot ?? args.baseDenyRead[0],
            keyOf(args),
          ),
        )
    }
  }

  let cwdPassNoted = false
  // A pass in a cwd the sandbox lists empty: `node --test` under
  // `sandbox: {}` found no test file, exited 0, and the hollow pass was
  // saved under a key folding files it never saw. Only a task with inputs
  // (`keyRoot`) and no read declared in its cwd.
  if (exitCode === 0 && violations.length === 0 && args.keyRoot !== undefined) {
    const cwd = toRealPath(args.cwd)
    // A Linux write grant binds what it names readable too: `write: ['.']`
    // and `writeRoot` read their cwd.
    const granted = [
      ...grantedRead,
      ...(args.config.walled?.reads ?? []),
      ...(process.platform === 'linux' ? args.config.allowWrite : []),
    ].map(toRealPath)
    const declaresNone = !args.config.allowRead.some((g) =>
      atOrUnder(toRealPath(path.resolve(args.cwd, g)), cwd),
    )
    if (declaresNone && !granted.some((g) => atOrUnder(cwd, g))) {
      cwdPassNoted = true
      violations.push({
        timestamp: new Date(),
        hint: true,
        line:
          `vx: the task passed while this sandbox granted no read of its own working directory ` +
          `(${args.cwd}): it saw that directory empty, so a test runner finds no test file and ` +
          "passes. If it reads its project, grant it: `sandbox: { allow: { read: ['.'] } }`.",
      })
    }
  }

  // A pass that looked for a workspace file the wall hid: Prettier in a
  // project found no root `.prettierrc`, checked on its defaults, and the
  // pass was saved; plain, it failed. An uncached task too: a program a
  // task ran loaded `libcjson.so.1` from a dependency's dependency, found
  // it hidden, fell back to the system's older copy, and passed on the
  // wrong library. Only files in the workspace: outside it the wall hides
  // credentials alone. A walled path (`.git`) has no grant to give, and a
  // directory's grant would key all of it.
  const workspace = args.keyRoot ?? args.baseDenyRead[0]
  if (exitCode === 0 && workspace !== undefined) {
    const root = toRealPath(workspace)
    const walls = baselines.denyRead.map(toRealPath)
    const hidden = hiddenReadsOutside(recorded, {
      within: args.reportWithin,
      linked: args.reportLinked,
      config: args.config,
      skip: [taskTmpRoot()],
    }).filter((p) => {
      // Named through a link, judged by its target too: `local -> .env`.
      const real = toRealPath(p)
      return (
        atOrUnder(p, root) &&
        // The repository's own data (`.git/info/exclude`, a worktree's
        // `.git` file) is walled: git and the tools that ask it for ignore
        // rules probe it, and it holds nothing to grant a pass.
        !p.split(path.sep).includes('.git') &&
        [p, real].every(
          (q) =>
            !walls.some((w) => atOrUnder(q, w) && !atOrUnder(root, w)) &&
            // A dependency that probed `.env` and swallowed the miss must not
            // be told how to reach it (fix.ts, Security 2026-10-12).
            !isCredential(q, []),
        ) &&
        statOrAbsent(p)?.isFile() === true
      )
    })
    if (hidden.length > 0)
      violations.push(...(await hiddenReadsNotes(hidden, args, baselines.denyRead)))
  }

  // A pass after listing a folder of its project that the sandbox showed
  // in part, hiding files the key holds: with only `go.mod` granted (the
  // fix line for its first refused read), `go build ./...` listed the
  // project, found no package, built nothing, passed and was cached under
  // a key folding every Go file. A cached task only (its keyed files).
  if (
    exitCode === 0 &&
    process.platform === 'linux' &&
    args.keyRoot !== undefined &&
    ((args.keyedFiles?.length ?? 0) > 0 || args.inputFiles !== undefined) &&
    denials.listed.length > 0
  ) {
    const project = toRealPath(args.reportWithin)
    const partial = listedInPart(
      // As traced or resolved: the cheap cut before listedInPart's capped reads.
      denials.listed.filter((d) => atOrUnder(d, args.reportWithin) || atOrUnder(d, project)),
      {
        granted: [...grantedRead, ...(args.config.walled?.reads ?? []), ...args.config.allowWrite],
        walls: [...baselines.denyRead, ...(args.config.walled?.walls ?? [])],
        within: args.reportWithin,
        // The note above says it for the cwd.
        skip: cwdPassNoted ? [args.cwd] : [],
        named: [],
      },
    ).filter((p) => atOrUnder(p.dir, project))
    if (partial.length > 0) {
      const root = toRealPath(args.keyRoot)
      const files =
        args.keyedFiles?.map((f) => f.path) ?? (await args.inputFiles?.().catch(() => [])) ?? []
      const keyed = inputsAt(files)
      const unseen = partial
        .map(({ dir, hidden }) => ({
          dir,
          hidden: hidden.filter((n) => keyed(relPosix(root, path.join(dir, n)))),
        }))
        .filter((p) => p.hidden.length > 0)
      if (unseen.length > 0)
        violations.push(listedInPartHint(unseen, args.reportWithin, args.keyRoot, undefined, true))
      else {
        // It hid no input, but a folder of files like its inputs in another
        // folder: vitest under `read: ['src/**']` listed its project, never
        // saw `test/`, passed and was cached, its failing test never run.
        const alike = await hiddenAlike(
          partial,
          files.map((f) => path.join(root, f)),
          args,
        )
        if (alike.length > 0)
          violations.push(hiddenAlikeHint(alike, args.reportWithin, keyOf(args)))
      }
    }
  }
  // Last: the notes above ask whether nothing else was said.
  if (denials.othersRead !== undefined) violations.push(...denials.othersRead)
  if (denials.unkeyedRead !== undefined) violations.push(denials.unkeyedRead)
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
  /** Whether a folder grant (absolute) would reach another task's declared output. */
  othersIn: (dir: string) => boolean = () => false,
  /** The repository's git data, sealed (`gitDataDirs`): no grant there. */
  gitDirs: readonly string[] = [],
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
  // A home at the root (`HOME=/`, below) holds every path, the temp roots too.
  const inHome = (p: string): boolean =>
    home !== path.parse(home).root && atOrUnder(p, home) && !temps.includes(home)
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
  // A credential store, or a path under a deny entry other than the ones
  // holding the project (vx's own store), is walled on purpose, as for a
  // hidden read: `echo >> ~/.netrc` was told to grant
  // `'../../../../../tmp/hreal/.netrc'`, and `~/.npmrc` by name.
  const stores = [
    ...new Set([...credentialStorePaths(os.homedir()), ...credentialStorePaths(home)]),
  ]
  // The repository's git data has a note of its own (below).
  const sealed = paths.filter(
    (p) =>
      !gitDirs.some((d) => atOrUnder(p, d)) &&
      [p, toRealPath(p)].some(
        (q) =>
          walls.some((w) => atOrUnder(q, w) && !atOrUnder(project, w)) || isCredential(q, stores),
      ),
  )
  const folderOf = (p: string): string => {
    const cache = toolCache(p)
    if (cache !== undefined && (cache !== p || isDir(p))) return `${cache}/`
    const dir = path.dirname(p)
    return isDir(p) ? `${p}/` : atOrUnder(home, dir) || atOrUnder(project, dir) ? p : `${dir}/`
  }
  // A folder holding another task's output narrows to the file written.
  // None where the file is in one, the task made a folder, or on Linux,
  // where a file grant binds its folder.
  const othersNear = new Set<string>()
  const grantOf = (p: string): string | undefined => {
    const g = folderOf(p)
    if (!othersIn(g.endsWith('/') ? g.slice(0, -1) : g)) return g
    if (!isDir(p) && process.platform !== 'linux' && !othersIn(p)) return p
    othersNear.add(p)
    return undefined
  }
  // On Linux a file grant binds its directory, and vx refuses a bind that
  // holds the workspace's `.git` or `.vx`: a task writing a root
  // `tsconfig.tsbuildinfo` was told to grant `../root.tsbuildinfo`, and
  // following that the next run refused the grant (2026-12-09).
  const walledDir = (g: string): boolean => {
    if (process.platform !== 'linux' || g.endsWith('/')) return false
    const dir = path.dirname(g)
    return (
      atOrUnder(project, dir) &&
      (walls.includes(dir) || statOrAbsent(path.join(dir, '.git')) !== undefined)
    )
  }
  // The repository's own data is sealed: `git status` refreshing its index
  // wrote `.git/index.lock`, and the grant this named was refused.
  const gitData = paths.filter((p) => gitDirs.some((d) => atOrUnder(p, d)))
  const unbindable = paths.filter((p) => {
    const g = scratchTemp(p) || gitData.includes(p) || sealed.includes(p) ? undefined : grantOf(p)
    return g !== undefined && walledDir(g)
  })
  const grants = [
    ...new Set(
      paths
        .filter((p) => !scratchTemp(p) && !gitData.includes(p) && !sealed.includes(p))
        .map(grantOf)
        .filter((g): g is string => g !== undefined && !walledDir(g)),
    ),
  ].filter(
    (g, _, all) =>
      !all.some(
        (o) => o !== g && o.endsWith('/') && atOrUnder(g.replace(/\/$/, ''), o.slice(0, -1)),
      ),
  )
  const temp = paths.some((p) => scratchTemp(p) && !gitData.includes(p) && !sealed.includes(p))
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
  const noGrant =
    unbindable.length === 0
      ? ''
      : ` No grant can cover ${
          grants.length > 0
            ? unbindable.slice(0, 3).join(', ')
            : unbindable.length === 1
              ? 'it'
              : 'them'
        }: a file grant binds its ` +
        `directory, which holds the workspace's .git or vx's own files. Have the command ` +
        `write inside the project instead.`
  const near =
    othersNear.size === 0
      ? ''
      : ` No grant can cover ${[...othersNear].slice(0, 3).join(', ')}: it is in, or its ` +
        `folder holds, another task's declared output. Have the command write a path of its own.`
  const git =
    gitData.length === 0
      ? ''
      : ` No grant can cover ${gitData.slice(0, 3).join(', ')}: the repository's git data ` +
        `stays read-only in every task.`
  const walledOff =
    sealed.length === 0
      ? ''
      : ` ${sealed.slice(0, 3).join(', ')} ${sealed.length === 1 ? 'is' : 'are'} walled on ` +
        `purpose, so vx suggests no grant for ${sealed.length === 1 ? 'it' : 'them'}.`
  const line =
    grants.length === 0
      ? `${refused}${noGrant}${near}${git}${walledOff}${temp}`
      : `${refused} If the task needs ${one ? 'one' : 'them'}, grant ${what}, e.g. ` +
        `\`allow: { write: [${spelled.join(', ')}] }\`.${noGrant}${near}${git}${walledOff}${temp}`
  return { timestamp: new Date(), hint: true, line }
}

/**
 * The note for writes refused in a dependency's declared outputs: never a
 * grant there while that task's glob takes them. If this task rebuilds
 * them, run that task or keep this one from rebuilding; if they are its
 * own files in its own project (`ctest` writes `build/Testing/` beside
 * CMake's `build/**`, and was told only to run its dependencies, which it
 * did), move them, or take them out of that task's outputs and grant them.
 */
function upstreamWritesHint(paths: readonly string[], within: string): SandboxViolation {
  const real = toRealPath(within)
  const top: string[] = []
  for (const p of [...paths].sort())
    if (top.length === 0 || !atOrUnder(p, top[top.length - 1]!)) top.push(p)
  const shown = top
    .slice(0, 5)
    .map((p) => path.relative(real, p))
    .join(', ')
  const more = top.length > 5 ? ` and ${top.length - 5} more` : ''
  const said =
    `vx: the task tried to write in a dependency's declared outputs (${shown}${more}), which ` +
    `the dependency's task writes; a write grant there is not the fix. If this task rebuilds ` +
    `them, run it with its dependencies (drop --exclude-dependencies) or keep it from ` +
    `rebuilding them.`
  return {
    timestamp: new Date(),
    hint: true,
    line: top.every((p) => atOrUnder(p, real))
      ? `${said} If they are this task's own files, have the command write elsewhere, or take ` +
        `them out of the dependency's outputs (a \`!\` entry in its \`outputs.files\`) and ` +
        `grant them to this task.`
      : said,
  }
}

/**
 * Linux: the folders a task listed that its mounts show only in part.
 * bwrap builds the path to each grant, so a folder above one lists only
 * what is granted there, and a tool that finds nothing in it says so in
 * its own words: `go test` in a module with `replace … => ../` listed the
 * parent module's folder, found no Go file, and failed with no line from
 * vx. Only folders inside the walls (outside them all is readable), and
 * never a walled path, `.git` or a credential among what they hid.
 */
function listedInPart(
  listed: readonly string[],
  opts: {
    granted: readonly string[]
    walls: readonly string[]
    within: string
    /** Folders said elsewhere: the cwd and all under it once its note is said. */
    skip: readonly string[]
    /** Paths another note already names. */
    named: readonly string[]
  },
): { dir: string; hidden: string[] }[] {
  if (listed.length === 0) return []
  const project = toRealPath(opts.within)
  const walls = opts.walls.map(toRealPath)
  const skip = opts.skip.map(toRealPath)
  const named = new Set(opts.named)
  const literal: string[] = []
  // A glob grant shows each folder on the way to what it may match: its
  // literal head resolved, then segment by segment until a `**`.
  const globs: { head: string; segs: InstanceType<typeof Bun.Glob>[]; deep: boolean }[] = []
  for (const g of opts.granted) {
    const at = wildcardAt(g)
    if (at === -1) {
      literal.push(toRealPath(g))
      continue
    }
    const cut = g.lastIndexOf('/', at)
    const rest = g.slice(cut + 1).split('/')
    const deep = rest.indexOf('**')
    globs.push({
      head: toRealPath(g.slice(0, cut) || '/'),
      segs: (deep === -1 ? rest : rest.slice(0, deep)).map((s) => new Bun.Glob(s)),
      deep: deep !== -1,
    })
  }
  const shown = (p: string): boolean =>
    literal.some((g) => atOrUnder(p, g) || atOrUnder(g, p)) ||
    globs.some((g) => {
      if (atOrUnder(g.head, p)) return true
      if (!atOrUnder(p, g.head)) return false
      const segs = relPosix(g.head, p).split('/')
      return segs.every((s, i) => (i < g.segs.length ? g.segs[i]!.match(s) : g.deep))
    })
  const walledOff = (p: string): boolean =>
    walls.some((w) => atOrUnder(p, w) && !atOrUnder(project, w))
  const out: { dir: string; hidden: string[] }[] = []
  let read = 0
  for (const raw of listed) {
    // The cheap tests first, on the path as traced (absolute): a failed
    // shard may have listed thousands, and each realpath and readdir holds
    // the loop a DTE worker's heartbeat needs.
    if (!walls.some((w) => atOrUnder(raw, w)) || literal.some((g) => atOrUnder(raw, g))) continue
    if (read++ >= 64) break
    const dir = toRealPath(raw)
    if (skip.some((s) => atOrUnder(dir, s)) || !walls.some((w) => atOrUnder(dir, w))) continue
    if (walledOff(dir) || literal.some((g) => atOrUnder(dir, g))) continue
    let names: string[]
    try {
      names = readdirSync(dir).sort()
    } catch {
      continue
    }
    const hidden = names.filter((n) => {
      const p = path.join(dir, n)
      return n !== '.git' && !named.has(p) && !shown(p) && !walledOff(p) && !isCredential(p, [])
    })
    if (hidden.length > 0 && !out.some((o) => o.dir === dir)) out.push({ dir, hidden })
  }
  return out.sort((a, b) => b.dir.length - a.dir.length || (a.dir < b.dir ? -1 : 1))
}

/**
 * Of each folder listed in part, the folders it hid that hold a file of a
 * kind (extension) the task's inputs hold in another folder under it:
 * never a dot folder, `node_modules`, a task's declared output or a nested
 * project. One capped walk (500 entries a folder, 2,000 in all), nested projects pruned.
 */
async function hiddenAlike(
  partial: readonly { dir: string; hidden: readonly string[] }[],
  inputs: readonly string[],
  args: SandboxedRunArgs,
): Promise<{ dir: string; hidden: string[] }[]> {
  if (inputs.length === 0) return []
  const outputs = [...(args.ownedOutputs ?? []), ...(args.upstreamOutputs ?? [])].map(toRealPath)
  // A project nested in this one has tasks of its own: not this task's to read.
  const nested = (args.keyNested ?? []).map(toRealPath)
  const known = await args.outputOwners?.().catch(() => undefined)
  const others =
    known === undefined ? undefined : othersOutputsAt(known.owners, args.reportWithin, known.root)
  const out: { dir: string; hidden: string[] }[] = []
  // One budget for the whole note: it runs on the run's loop after a pass.
  const budget = { left: 2000 }
  for (const { dir, hidden } of partial) {
    const kinds = new Set(
      inputs
        .filter((f) => atOrUnder(f, dir) && path.dirname(f) !== dir)
        .map((f) => path.extname(f))
        .filter((e) => e !== ''),
    )
    if (kinds.size === 0) continue
    const alike = hidden.filter((n) => {
      const p = path.join(dir, n)
      if (n.startsWith('.') || n === 'node_modules') return false
      if (outputs.some((o) => atOrUnder(p, o))) return false
      if (others?.of(p) !== undefined || others?.reached(toRealPath(p)) === true) return false
      if (nested.some((d) => atOrUnder(p, d))) return false
      return holdsKind(p, kinds, nested, budget)
    })
    if (alike.length > 0) out.push({ dir, hidden: alike })
  }
  return out
}

/** The note for `hiddenAlike`'s folders, with the grant and key of the first. */
function hiddenAlikeHint(
  alike: readonly { dir: string; hidden: readonly string[] }[],
  within: string,
  key: KeyScope | undefined,
): SandboxViolation {
  const each = alike.slice(0, 3).map(({ dir, hidden }) => {
    const more = hidden.length > 4 ? ` and ${hidden.length - 4} more` : ''
    return `${dir} (it hid ${hidden.slice(0, 4).join(', ')}${more})`
  })
  const more = alike.length > 3 ? ` and ${alike.length - 3} more` : ''
  const first = path.join(alike[0]!.dir, alike[0]!.hidden[0]!)
  const grant = `${relPosix(toRealPath(within), first)}/`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task passed after listing folders this sandbox shows only in part, which hid ` +
      `folders holding files like its inputs, so it never saw them and the pass may be ` +
      `hollow: ${each.join(', ')}${more}. If the task reads what they hold, grant them, e.g. ` +
      `\`allow: { read: [${jsString(grant)}] }\`${keyEntryHint(first, within, key)}.`,
  }
}

/**
 * Whether folder `dir` holds a file whose extension is in `kinds`, outside
 * the nested projects, within 500 entries and what is left of `budget`.
 */
function holdsKind(
  dir: string,
  kinds: ReadonlySet<string>,
  nested: readonly string[],
  budget: { left: number },
): boolean {
  const stack = [dir]
  let seen = 0
  while (stack.length > 0 && seen < 500 && budget.left > 0) {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(stack.pop()!, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > 500 || --budget.left < 0) break
      if (e.isDirectory()) {
        const sub = path.join(e.parentPath, e.name)
        if (!e.name.startsWith('.') && e.name !== 'node_modules' && !nested.includes(sub))
          stack.push(sub)
      } else if (e.isFile() && kinds.has(path.extname(e.name))) return true
    }
  }
  return false
}

/** Whether a workspace-relative path is, or holds, one of the task's input files. */
function inputsAt(files: readonly string[]): (rel: string) => boolean {
  const keyed = new Set<string>()
  for (const f of files)
    for (let p = f; p !== '.' && p !== '' && !keyed.has(p); p = path.posix.dirname(p)) keyed.add(p)
  return (rel) => keyed.has(rel)
}

/**
 * The note for folders listed in part: each and what it hid, deepest
 * first, and a grant of the deepest that is not the workspace root (an
 * agent applies a suggestion as given, and the root's grant reads every
 * project). The root alone gets no grant.
 */
function listedInPartHint(
  partial: readonly { dir: string; hidden: readonly string[] }[],
  within: string,
  root: string | undefined,
  key: KeyScope | undefined,
  /** A pass: what it hid is keyed, so the pass may have skipped it. */
  passed = false,
): SandboxViolation {
  const each = partial.slice(0, 3).map(({ dir, hidden }) => {
    const more = hidden.length > 4 ? ` and ${hidden.length - 4} more` : ''
    return `${dir} (it hid ${hidden.slice(0, 4).join(', ')}${more})`
  })
  const more = partial.length > 3 ? ` and ${partial.length - 3} more` : ''
  const top = root === undefined ? undefined : toRealPath(root)
  const folder = partial.find((p) => p.dir !== top)?.dir
  const said = passed
    ? `vx: the task passed after listing folders this sandbox shows only in part, which hid ` +
      `its inputs, so it never saw them and the pass may be hollow: ` +
      `${each.join(', ')}${more}.`
    : `vx: the task listed folders this sandbox shows only in part, so it saw nothing else ` +
      `there, and no violation names that: ${each.join(', ')}${more}.`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      folder === undefined
        ? `${said} If the task reads what they hold, grant what it reads there.`
        : `${said} If the task reads what they hold, grant the folder, e.g. ` +
          `\`allow: { read: [${jsString(path.relative(toRealPath(within), folder) || '.')}] }\`` +
          `${keyEntryHint(folder, within, key)}.`,
  }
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
function keyEntryHint(p: string, within: string, key: KeyScope | undefined): string {
  if (key === undefined) return ''
  const root = toRealPath(key.root)
  if (!atOrUnder(p, root)) return ''
  const project = toRealPath(within)
  const own = atOrUnder(p, project) && !key.nested.some((d) => atOrUnder(p, toRealPath(d)))
  const [field, base] = own ? ['files', project] : ['workspaceFiles', root]
  const rel = relPosix(base, p)
  if (rel.split('/').includes('.git')) {
    // A file that is no commit's name (`.git/info/exclude`, a linter's
    // ignore list) is keyed by what it holds: `git rev-parse HEAD` missed
    // every commit and never saw an edit there.
    if (statOrAbsent(p)?.isFile() === true && !namesCommit(p))
      return (
        ', and, if the output depends on it, key what it holds: ' +
        `\`inputs: { runtime: [${jsString(`cat ${shellQuote(relPosix(project, p))}`)}] }\``
      )
    return GIT_KEY
  }
  const dir = statOrAbsent(p)?.isDirectory() === true
  const glob = rel === '' ? '**' : dir ? `${taskGlobOf(rel)}/**` : taskGlobOf(rel)
  return `, and, if the output depends on it, key it: \`inputs: { ${field}: [${jsString(glob)}] }\``
}

/** What under .git names the commit checked out: `git rev-parse HEAD` keys a read there. */
const GIT_COMMIT_FILES = /^(?:HEAD|ORIG_HEAD|FETCH_HEAD|packed-refs|refs|logs|objects)$/

/**
 * The git dir holding `p`, a path under a `.git`: the nearest folder above
 * it with a `HEAD` file and objects (or a worktree's `commondir`). A
 * submodule's (`.git/modules/<path>`) and a linked worktree's
 * (`.git/worktrees/<name>`) lie below the `.git`, so the name after `.git`
 * said `modules` for their `HEAD`, keyed by `cat`.
 */
function gitDirOf(p: string): string | undefined {
  for (let dir = path.dirname(p); path.basename(dir) !== ''; dir = path.dirname(dir)) {
    // `logs/` holds a `HEAD` too (the reflog): a git dir has objects or a commondir.
    if (
      statOrAbsent(path.join(dir, 'HEAD'))?.isFile() === true &&
      (statOrAbsent(path.join(dir, 'objects')) ?? statOrAbsent(path.join(dir, 'commondir'))) !==
        undefined
    )
      return dir
    if (path.basename(dir) === '.git') return undefined
  }
  return undefined
}

/** What grants `p`: for a commit's name, its whole git dir, which git reads with it. */
function gitGrant(p: string): string {
  return namesCommit(p) ? (gitDirOf(p) ?? p) : p
}

/** Does `p`, under a `.git`, name the commit checked out (its git dir's `HEAD`, refs, objects)? */
function namesCommit(p: string): boolean {
  const dir = gitDirOf(p)
  if (dir === undefined) return false
  return GIT_COMMIT_FILES.test(path.relative(dir, p).split(path.sep)[0] ?? '')
}

/**
 * A cached task's key entry for what it reads under .git: `vx lock` refuses
 * a glob there (git never lists it), so a command's answer keys it.
 */
const GIT_KEY =
  ", and, if the output depends on it, key what it reads there: `inputs: { runtime: ['git rev-parse HEAD'] }`"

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
  /** The paths a key entry may name; another task's output is keyed by its edge alone. */
  keyable: readonly string[] = paths,
): SandboxViolation {
  const shown = paths.slice(0, 5).join(', ')
  const more = paths.length > 5 ? ` and ${paths.length - 5} more` : ''
  const project = toRealPath(within)
  const deny = walled.map(toRealPath)
  // Named through a link, judged by its target too: `cfg -> ../../.env`
  // read as `cfg` must not be granted as if it were no credential.
  const open = (p: string) =>
    [p, toRealPath(p)].every(
      (q) =>
        !deny.some((w) => atOrUnder(q, w) && !atOrUnder(project, w)) &&
        (q === p || !isCredential(q, [])),
    )
  // A path a key entry may name first, so the example keys what needs it.
  const grantable = paths.find((p) => open(p) && keyable.includes(p)) ?? paths.find(open)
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
          `\`allow: { read: [${jsString(grantSpelling(gitGrant(grantable), walled, within))}] }\`` +
          `${keyEntryHint(grantable, within, keyable.includes(grantable) ? key : undefined)}.`,
  }
}

/**
 * `hiddenReadsHint`, and for another task's declared output among the
 * paths, the edge that keys it in place of an `inputs` entry: `vx lock`
 * refuses one there, and a follower of the note looped (2026-12-10, as
 * #6220 for a reported read). A dependency's output is keyed by its edge
 * already, so it is named for no key either.
 */
async function hiddenReadsNotes(
  hidden: readonly string[],
  args: SandboxedRunArgs,
  walled: readonly string[],
): Promise<SandboxViolation[]> {
  const key = keyOf(args)
  const plain = () => [hiddenReadsHint(hidden, walled, args.reportWithin, key)]
  // The lock's owners are asked only for a path in the workspace.
  if (
    key === undefined ||
    args.outputOwners === undefined ||
    !hidden.some((p) => atOrUnder(p, toRealPath(key.root)))
  )
    return plain()
  // A note never breaks a run: with no owners known it keys as before.
  const known = await args.outputOwners().catch(() => undefined)
  if (known === undefined) return plain()
  const others = othersOutputsAt(known.owners, args.reportWithin, known.root)
  // Through a link, by its target too; a folder, by any output in it.
  const owned = new Set(
    hidden.filter(
      (p) =>
        others.of(p) !== undefined ||
        others.of(toRealPath(p)) !== undefined ||
        (statOrAbsent(p)?.isDirectory() === true && others.reached(toRealPath(p))),
    ),
  )
  if (owned.size === 0) return plain()
  const rest = hidden.filter((p) => !owned.has(p))
  const notes = [
    // Granted, each is read; keyed, only its edge.
    hiddenReadsHint(hidden, walled, args.reportWithin, key, rest),
  ]
  // `othersOutputsHint` names the owners outside the `dependsOn` closure.
  const records = [...owned].map((p): SandboxViolation => ({
    line: '',
    timestamp: new Date(),
    path: others.of(p) === undefined ? toRealPath(p) : p,
    ignorable: ['read'],
    opened: 'read',
  }))
  const edge = othersOutputsHint(records, args.reportWithin, known.root, known.owners, [], 'read')
  if (edge !== undefined) notes.push(edge)
  return notes
}

/**
 * A path as a committed config spells its grant: from the project inside
 * the walls (the absolute path holds only on the machine that printed
 * it), `~/…` under home, else absolute.
 */
function grantSpelling(p: string, walled: readonly string[], within: string): string {
  return walled.some((w) => atOrUnder(p, toRealPath(w)))
    ? path.relative(toRealPath(within), p) || '.'
    : (homeSpelling(p) ?? p)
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

/**
 * Where each output of a task outside the dependsOn closure, or inside it
 * with no key on the way folding it, starts. A head of `.`
 * (`**\/*.tsbuildinfo` at the root) is left out: it reaches every grant,
 * and would trace every task's reads to note a rare one.
 */
function otherHeads(
  owners: readonly OutputOwnerOf[],
  root: string,
  real = true,
  folders = false,
): string[] {
  const at = real ? toRealPath(root) : root
  return owners
    .filter((o) => o.dependency !== true || o.unkeyed !== undefined)
    .flatMap((o) =>
      o.files
        .filter((g) => !g.startsWith('!'))
        .map((g) => [g, staticPrefix(g)] as const)
        .filter(([g, h]) => !folders || h !== g)
        .map(([, h]) => h),
    )
    .filter((h) => h !== '.' && h !== '')
    .map((h) => (real ? toRealPath(path.join(at, h)) : path.join(at, h)))
}

/**
 * Whether a grant reaches another task's declared output with no
 * `dependsOn` path to it, or none its key folds: only then are a task's granted reads traced
 * (`tracePaths`) for `othersOutputReadsNote`, so a task with none pays
 * nothing. Asked before the command runs.
 */
export async function readsOthersOutputs(
  args: SandboxedRunArgs,
  grantedRead: readonly string[],
): Promise<boolean> {
  if (process.platform !== 'linux' || args.outputOwners === undefined) return false
  const known = await args.outputOwners().catch(() => undefined)
  if (known === undefined) return false
  const heads = otherHeads(known.owners, known.root)
  const granted = grantedRead.map((g) => toRealPath(absolutize(g, args.cwd)))
  return heads.some((h) => granted.some((g) => atOrUnder(h, g) || atOrUnder(g, h)))
}

/**
 * Whether a granted call opened a folder, asked of the host once a path: a
 * folder listed is a walk, not a read of what it holds (`tsc --noEmit`
 * lists a dependency's `dist/` on its way past it, react-router). A
 * `readlink` reads the link, wherever it leads. A path the host cannot
 * stat (EACCES, ELOOP) counts as a file: one path, not the whole note.
 */
function folderOnce(): (syscall: string, p: string) => boolean {
  const seen = new Map<string, boolean>()
  return (syscall, p) => {
    if (syscall === 'readlink' || syscall === 'readlinkat') return false
    let dir = seen.get(p)
    if (dir === undefined) {
      try {
        dir = statOrAbsent(p)?.isDirectory() === true
      } catch {
        dir = false
      }
      seen.set(p, dir)
    }
    return dir
  }
}

/**
 * The notes for a granted read of another task's declared output with no
 * `dependsOn` path to that task: a `test` granted `read: ['.']` read its
 * project's `dist/` while `build` was still writing it, and once `build`
 * had run, cached what it read under a key that holds no part of it
 * (M 2026-12-10, "warn and name the edge"). And for a miss there: a `test`
 * that ran before `build` wrote `dist/a.js` failed `No such file`, and vx
 * said nothing. Linux only: macOS logs no granted read. Asked only where
 * `readsOthersOutputs` traced the reads.
 */
export async function othersOutputReadsNote(
  trace: string,
  args: SandboxedRunArgs,
  startedAt: number,
): Promise<SandboxViolation[]> {
  if (args.outputOwners === undefined || trace.length === 0) return []
  const known = await args.outputOwners().catch(() => undefined)
  if (known === undefined) return []
  // A path under no head, with no segment naming a head's folder, is passed
  // before a realpath: a lint's 15,000 opens cost ~40 ms more resolved one by one.
  const heads = [
    ...otherHeads(known.owners, known.root),
    ...otherHeads(known.owners, known.root, false),
  ]
  const names = new Set(heads.map((h) => path.basename(h)))
  // The folder a glob's files lie in (`dist` of `dist/**`), looked for
  // before it was there, is a walk, not a miss of an output: a type check
  // ran beside the build on a fresh checkout. The host may lack it, so it
  // is told by the glob, not by a stat.
  const folders = new Set([
    ...otherHeads(known.owners, known.root, true, true),
    ...otherHeads(known.owners, known.root, false, true),
  ])
  // A path looked for to write there (`tsc` stats `dist/sessions`, then
  // makes it) is a write, which has its own note. Read once a miss asks:
  // a pass over a test shard's 150 MB trace took ~90-190 ms (solid).
  let wrote: string[] | undefined
  const written = (): string[] =>
    (wrote ??= observedWrites(trace).map((r) => r.slice(r.indexOf(' ', 'deny '.length) + 1)))
  const real = realPathOnce()
  // By its folder resolved, which a suite's thousands of opens share.
  const resolved = (p: string): string => path.join(real(path.dirname(p)), path.basename(p))
  const listed = folderOnce()
  const read = new Set<string>()
  const missed = new Set<string>()
  const absent = new Set<string>()
  for (const c of deniedCalls(trace, args.cwd, true)) {
    // A refused read has its own note (`hiddenReadsNotes`). A miss is one
    // only where a read would have found the file: no PATH search
    // (`execve`), no `chdir`, no open to write.
    const miss = c.errno === 'ENOENT' && c.writes !== true && !NOT_READS.has(c.syscall)
    if (c.read !== true && !miss) continue
    const spelled = absolutize(c.rawPath, c.dir ?? args.cwd)
    // A plain spelling is judged as spelled. One through `..` (a relative
    // open is spelled from the cwd: `q/../p/dist/o`), or under no head
    // (a link: `node_modules/p` to `../../p`), is judged by its folder
    // resolved, where a segment names a head's folder, as
    // `unkeyedReadsNote` does.
    let at = trimSep(spelled)
    if (at !== path.normalize(at) || !heads.some((h) => atOrUnder(at, h))) {
      if (!at.split(path.sep).some((s) => names.has(s))) continue
      at = resolved(at)
      if (!heads.some((h) => atOrUnder(at, h))) continue
    }
    if (!miss) {
      const p = real(spelled)
      if (read.has(p) || listed(c.syscall, p)) continue
      read.add(p)
      continue
    }
    // Missing on the host too, or made since the task started (the build
    // it raced): a file the host had all along was hidden, not missed.
    // A path the task made unreadable (EACCES, ELOOP) is skipped, not the note.
    let st: ReturnType<typeof lstatOrAbsent>
    try {
      st = lstatOrAbsent(spelled)
    } catch {
      continue
    }
    if (st?.isDirectory() === true || folders.has(at)) continue
    if (written().some((w) => atOrUnder(w, at) || atOrUnder(resolved(w), at))) continue
    const p = resolved(spelled)
    if (st === undefined) absent.add(p)
    else if (st.ctimeMs >= startedAt) missed.add(p)
  }
  // The files the build then made lead: a resolver's guesses the host
  // never had (`server.ts`, `server.tsx` beside the `server.js` it wanted)
  // came first and hid it among 165 more (solid).
  for (const p of absent) missed.add(p)
  // `othersOutputsHint` names only an owner outside the dependsOn closure.
  const records = (paths: Set<string>) =>
    [...paths].map((p): SandboxViolation => ({
      line: '',
      timestamp: new Date(),
      path: p,
      ignorable: ['read'],
      opened: 'read',
    }))
  return [
    othersOutputsHint(records(read), args.reportWithin, known.root, known.owners, [], 'read'),
    unkeyedOutputsHint(
      records(await unkeyedBy(read, args)),
      args.reportWithin,
      known.root,
      known.owners,
    ),
    othersOutputsHint(records(missed), args.reportWithin, known.root, known.owners, [], 'missed'),
  ].filter((v) => v !== undefined)
}

/**
 * The reads no input glob keys: `inputs.tasks: []` with the dependency's
 * `dist/**` in `inputs.files` keys those bytes, so no note is due there.
 */
async function unkeyedBy(read: Set<string>, args: SandboxedRunArgs): Promise<Set<string>> {
  if (read.size === 0) return read
  // No key to judge against: no note.
  if (args.keyRoot === undefined) return new Set()
  const files =
    args.keyedFiles?.map((f) => f.path) ?? (await args.inputFiles?.().catch(() => [])) ?? []
  if (files.length === 0) return read
  const root = toRealPath(args.keyRoot)
  const keyed = new Set(files)
  return new Set([...read].filter((p) => !keyed.has(relPosix(root, p))))
}

/**
 * The note for a granted read of a keyed dependency's file git ignores,
 * reached by a link or a read grant,
 * and no task declares (`ExecuteSandbox.unkeyedReads`): no key holds it
 * and no hit lays it, so `dist/` written under `outputs: { files: [] }`
 * held another branch's build after a switch, and the reader cached what
 * it made from it. A note, never a refusal: a task may keep its own cache
 * undeclared (M 2026-12-10). Linux only, as `othersOutputReadsNote`.
 */
export function unkeyedReadsNote(
  trace: string,
  args: SandboxedRunArgs,
): SandboxViolation | undefined {
  const unkeyed = args.unkeyedReads ?? []
  if (unkeyed.length === 0 || trace.length === 0) return undefined
  // `ignore.read` says a read is no finding: a dependency's `__pycache__`
  // its importers read is a cache, its key the sources'. A path is listed
  // as itself too: `[id]` in one is no class (`matchesIgnore`).
  const patterns = args.config.ignore?.read ?? []
  const globs = patterns.map((pat) => new Bun.Glob(pat))
  const ignored = (p: string): boolean => patterns.includes(p) || globs.some((g) => g.match(p))
  const real = realPathOnce()
  const listed = folderOnce()
  const read = new Map<string, readonly string[]>()
  // Resolved only where a segment names one (`dist`): a lint's 15,000
  // opens cost ~40 ms more resolved one by one (`othersOutputReadsNote`).
  const names = new Set(unkeyed.map((u) => path.basename(u.path)))
  // By path, up the read's folders: beside a narrower output glob
  // (`dist/*.js`) each undeclared file is its own entry, thousands of them.
  const byPath = new Map(unkeyed.map((u) => [u.path, u]))
  const wallOf = (p: string): (typeof unkeyed)[number] | undefined => {
    for (let at = p; ; at = path.dirname(at)) {
      const u = byPath.get(at)
      if (u !== undefined || at === path.dirname(at)) return u
    }
  }
  for (const c of deniedCalls(trace, args.cwd, true)) {
    if (c.read !== true || c.errno !== '') continue
    const spelled = absolutize(c.rawPath, c.dir ?? args.cwd)
    if (!spelled.split(path.sep).some((s) => names.has(s))) continue
    const p = real(spelled)
    if (read.has(p)) continue
    const u = wallOf(p)
    // A folder listed is a walk, not a read (`othersOutputReadsNote`).
    if (u !== undefined && !listed(c.syscall, p) && !ignored(p)) read.set(p, u.tasks)
  }
  if (read.size === 0) return undefined
  const root = args.keyRoot ?? args.cwd
  const shown = [...read.keys()].sort().map((p) => relPosix(toRealPath(root), p))
  const more = shown.length > 3 ? ` and ${shown.length - 3} more` : ''
  const tasks = [...new Set([...read.values()].flat())].sort()
  const who = tasks.length === 0 ? 'a task' : tasks.join(' or ')
  // Ready to paste: `ignore.read` starts at the project folder.
  const first = [...read.keys()].sort()[0]!
  const cache = `${relPosix(toRealPath(args.reportWithin), path.dirname(first))}/**`
  return {
    timestamp: new Date(),
    hint: true,
    line:
      `vx: the task read files git ignores that no task declares in its outputs: ` +
      `${shown.slice(0, 3).join(', ')}${more}. No key holds them and no hit lays them, so ` +
      `after a branch switch they can be another branch's. If ${who} writes them and this ` +
      `task's output depends on them, declare them in that task's outputs; if they are a ` +
      `cache, list them in this task's \`exec.sandbox.ignore.read\`, e.g. '${cache}'.`,
  }
}

/** The calls whose miss is no read: a PATH search, a cwd change. */
const NOT_READS = new Set(['execve', 'chdir'])

/** `p` without a trailing separator: `dist/` looked for is the folder `dist`. */
const trimSep = (p: string): string => (p.length > 1 && p.endsWith(path.sep) ? p.slice(0, -1) : p)
