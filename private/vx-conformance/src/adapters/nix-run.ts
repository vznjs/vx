#!/usr/bin/env bun
// A run as a Nix user makes it: nix-build the requested tasks' derivations
// from the workspace's default.nix, then copy each built task's `$out` (its
// declared outputs, at their workspace paths) back into the tree, as one
// copies out of `result`. Every build runs in Nix's sandbox; the harness's
// marks a build makes reach its log (nix.ts's MARK), and the run appends
// them to the tree's `.ran` as they come.
// argv[2]: JSON { tasks, projects?, args?, concurrency?, dry? }.
import { appendFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs'
import { readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MEET } from '../spec.ts'
import { BUILDS, jsRegExp, MARK, RESTORED } from './nix.ts'

interface Info {
  id: string
  drv: string
  out: string
  outRe: string[]
  outEx: string[]
  /** The task's limit on printing nothing, in seconds; 0: none. */
  idle: number
}

const req = JSON.parse(process.argv[2]!) as {
  tasks: string[]
  projects?: string[]
  args?: string[]
  concurrency?: number
  dry?: boolean
  verify?: boolean
}

const SKIP = new Set(['.git', 'node_modules'])
const SKIP_ROOT = new Set(['.home', '.ran', '.left', '.stop-watch'])

let root = process.cwd()
while (!existsSync(path.join(root, 'default.nix'))) {
  if (path.dirname(root) === root) {
    console.error('nix-run: no default.nix above the working directory')
    process.exit(1)
  }
  root = path.dirname(root)
}
const home = process.env['HOME']!
// A store of the case's own, under its home: its store directory is
// writable there, so the builds need no build users to fill it.
const store = `local?store=${home}/nix/store&state=${home}/nix/var&log=${home}/nix/log`
// What a build sees of the host besides its inputs: the system's tools (and
// the links /etc/alternatives resolves some through) and Bun, as a nixpkgs build sees its toolchain. Never the workspace or a home.
const toolchain = [
  ...new Set(
    ['/bin', '/usr', '/lib', '/lib64', '/etc/alternatives', path.dirname(process.execPath)].filter(
      (p) => existsSync(p),
    ),
  ),
]

const builds = path.join(root, BUILDS)
mkdirSync(builds, { recursive: true })

const meet = path.join(root, MEET)
mkdirSync(meet, { recursive: true })
// The sandbox's build user is not the case's owner.
chmodSync(meet, 0o777)

const run = JSON.stringify({
  // The toolchain's own directories, as a nixpkgs build gets its tools: never the caller's PATH, which would key every build.
  path: [
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.dirname(process.execPath),
  ].join(':'),
  tasks: req.tasks,
  ...(req.projects ? { projects: req.projects } : {}),
  args: req.args ?? [],
  nonce: crypto.randomUUID(),
})
const common = [
  '--store',
  store,
  '--option',
  'build-users-group',
  '',
  '--option',
  'substituters',
  '',
  '--option',
  'sandbox',
  'true',
  // A sandbox that cannot start fails the build, never runs it unsandboxed.
  '--option',
  'sandbox-fallback',
  'false',
  '--option',
  'build-dir',
  builds,
  '--option',
  'sandbox-paths',
  [...toolchain, `/meet=${meet}`].join(' '),
  path.join(root, 'default.nix'),
  '--argstr',
  'run',
  run,
]

const evaluated = Bun.spawnSync(
  ['nix-instantiate', '--eval', '--strict', '--json', '--read-write-mode', ...common, '-A', 'info'],
  { stdout: 'pipe', stderr: 'inherit' },
)
if (evaluated.exitCode !== 0) process.exit(evaluated.exitCode)
const info = JSON.parse(evaluated.stdout.toString()) as Info[]

// `--max-silent-time` is one for the whole build: the tightest a task of it asks for.
const idle = Math.min(...info.map((t) => t.idle).filter((n) => n > 0))

const build = Bun.spawn(
  [
    'nix-build',
    ...common,
    '-A',
    'selected',
    '--no-out-link',
    // Nix builds one derivation at a time unless told otherwise; a run fills every core, as `-j auto` asks.
    '--max-jobs',
    req.concurrency !== undefined ? String(req.concurrency) : 'auto',
    ...(req.dry ? ['--dry-run'] : []),
    ...(Number.isFinite(idle) ? ['--max-silent-time', String(idle)] : []),
    ...(req.verify ? ['--check'] : []),
  ],
  // On a terminal nix writes there itself: read here, it would wait for this process.
  { stdout: 'inherit', stderr: process.stderr.isTTY ? 'inherit' : 'pipe' },
)
let log = ''
let line = ''
const decoder = new TextDecoder()
const ran = path.join(root, '.ran')
for await (const chunk of build.stderr ?? []) {
  process.stderr.write(chunk)
  const text = decoder.decode(chunk, { stream: true })
  log += text
  const lines = (line + text).split('\n')
  line = lines.pop()!
  // A mark starts its line; the failure's echo of the log's last lines indents it.
  for (const l of lines) if (l.startsWith(MARK)) appendFileSync(ran, `${l.slice(MARK.length)}\n`)
}
const exit = await build.exited

await writeFile(
  path.join(home, 'nix-last.json'),
  JSON.stringify({ drvs: Object.fromEntries(info.map((t) => [t.id, t.drv])), log }),
)

if (!req.dry) {
  const restored: Record<string, string[]> = existsSync(path.join(root, RESTORED))
    ? await Bun.file(path.join(root, RESTORED)).json()
    : {}
  // Dependencies first, so a dependant's output at the same path is what stays.
  for (const t of info.toReversed()) {
    if (!existsSync(t.out)) continue
    if (t.outRe.length > 0) await clear(t)
    restore(t.out, root)
    restored[t.id] = [...new Set([...(restored[t.id] ?? []), ...filesOf(t.out)])]
  }
  await writeFile(path.join(root, RESTORED), JSON.stringify(restored))
}
process.exit(exit)

/** The files and links under a store tree, relative to it. */
function filesOf(dir: string): string[] {
  const out = Bun.spawnSync(['find', '.', '(', '-type', 'f', '-o', '-type', 'l', ')', '-print0'], {
    cwd: dir,
  })
  return out.stdout
    .toString()
    .split('\0')
    .filter(Boolean)
    .map((f) => f.slice(2))
}

/** Remove what the task's outputs match in the tree: the restore replaces it. */
async function clear(t: Info): Promise<void> {
  const inc = t.outRe.map(jsRegExp)
  const exc = t.outEx.map(jsRegExp)
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(path.join(root, rel), { withFileTypes: true })) {
      if (SKIP.has(e.name) || (rel === '' && SKIP_ROOT.has(e.name))) continue
      const r = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) await walk(r)
      else if (inc.some((x) => x.test(r)) && !exc.some((x) => x.test(r)))
        await rm(path.join(root, r), { force: true })
    }
  }
  await walk('')
}

/**
 * Copy a store tree into the workspace as `cp -R` does (links as links,
 * through a link to a directory), then make what it copied writable: the
 * store keeps only whether a file is executable.
 */
function restore(from: string, to: string): void {
  Bun.spawnSync(
    [
      'sh',
      '-c',
      // A file where the tree has a folder goes first: `--remove-destination`
      // replaces files only, and cp refuses to lay a folder over one.
      'cd "$1" && find . -mindepth 1 -type d -print0 | (cd "$2" && xargs -0 -r sh -c \'for p; do if [ -e "$p" ] && [ ! -d "$p" ]; then rm -f "$p"; fi; done\' sh) && ' +
        'cp -RP --remove-destination "$1/." "$2/" && cd "$1" && find . ! -type l -print0 | (cd "$2" && xargs -0 chmod u+w)',
      'sh',
      from,
      to,
    ],
    { stdout: 'inherit', stderr: 'inherit' },
  )
}
