// A sandboxed task's `./build.sh` that the host has but no grant reads is
// not there inside the sandbox: the shell says "not found", and no trace
// sees an `execve`. The verdict read the host's file and blamed its `#!`
// line (B-66).
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { sandboxReads } from '../src/sandbox/paths.js'
import { programMissing, shellVerdict } from '../src/orchestrator/shell-verdict.js'

let dir: string
beforeAll(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vx-verdict-sbx-')))
  await mkdir(path.join(dir, 'src'))
  await writeFile(path.join(dir, 'build.sh'), '#!/bin/sh\necho hi\n')
  await chmod(path.join(dir, 'build.sh'), 0o755)
  await symlink(path.join(dir, 'build.sh'), path.join(dir, 'src', 'link.sh'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

const sandbox = (allowRead: string[], allowWrite: string[] = []) => ({
  baseAllowRead: [path.join(dir, 'node_modules')],
  baseDenyRead: [dir],
  config: { allowRead, allowWrite },
})

describe('a script the sandbox hides', () => {
  it('is named as hidden, not blamed on its #! line', () => {
    const hidden = (f: string) => !sandboxReads(sandbox([path.join(dir, 'src')]), f)
    expect(shellVerdict({ code: 127, command: './build.sh', cwd: dir, bins: [], hidden })).toBe(
      `[vx] exit 127 is the shell's "not found": ./build.sh exists, but no sandbox grant reads it, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  it('is read through a grant at or above it, a write grant, or by its real path', () => {
    const f = path.join(dir, 'build.sh')
    expect([
      sandboxReads(sandbox([dir]), f),
      sandboxReads(sandbox([f]), f),
      sandboxReads(sandbox([], [dir]), f),
      sandboxReads(sandbox([path.join(dir, 'src')]), f),
      // A link under a grant whose target is not: the sandbox binds the target's path.
      sandboxReads(sandbox([path.join(dir, 'src')]), path.join(dir, 'src', 'link.sh')),
      sandboxReads(sandbox([`${dir}-other`]), f),
    ]).toEqual([true, true, true, false, false, false])
  })

  // `../.venv/bin/python -> /usr/bin/python3`: the target any task reads,
  // the root's `.venv` holding the link hidden. The verdict read the ELF
  // behind it and blamed a missing `#!` line.
  it('is hidden when a link to a readable file lies where no grant reads', async () => {
    const venv = path.join(dir, '.venv', 'bin')
    await mkdir(venv, { recursive: true })
    const host = path.join(`${dir}-host`, 'python3')
    await mkdir(path.dirname(host), { recursive: true })
    await writeFile(host, '\x7fELF')
    await chmod(host, 0o755)
    await symlink(host, path.join(venv, 'python'))
    const app = path.join(dir, 'src')
    const hidden = (f: string) => !sandboxReads(sandbox([app]), f)
    try {
      expect(
        shellVerdict({
          code: 127,
          command: '../.venv/bin/python x.py',
          cwd: app,
          bins: [],
          hidden,
        }),
      ).toBe(
        `[vx] exit 127 is the shell's "not found": ../.venv/bin/python exists, but no sandbox grant reads it, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
      )
      expect(sandboxReads(sandbox([app, path.join(dir, '.venv')]), path.join(venv, 'python'))).toBe(
        true,
      )
      // A folder link on the way, `tools -> <host>`, is judged where it lies too.
      await symlink(`${dir}-host`, path.join(dir, 'tools'))
      expect([
        sandboxReads(sandbox([app]), path.join(dir, 'tools', 'python3')),
        sandboxReads(
          {
            ...sandbox([app, `${dir}-host`]),
            config: {
              allowRead: [app, `${dir}-host`],
              allowWrite: [],
              linkedReads: [{ at: path.join(dir, 'tools') }],
            },
          },
          path.join(dir, 'tools', 'python3'),
        ),
      ]).toEqual([false, true])
    } finally {
      await rm(`${dir}-host`, { recursive: true, force: true })
      await rm(path.join(dir, 'tools'), { force: true })
    }
  })

  // Only the workspace root and the credential stores are denied: a tool
  // outside them (`/opt/tool/bin/x`) runs, and its missing `#!`
  // interpreter is the verdict, not a grant it never needed.
  it('reads a file outside every denial with no grant', () => {
    const f = path.join(`${dir}-other`, 'tool.sh')
    expect([
      sandboxReads(sandbox([]), f),
      sandboxReads({ ...sandbox([]), baseDenyRead: [`${dir}-other`] }, f),
      sandboxReads({ ...sandbox([f]), baseDenyRead: [`${dir}-other`] }, f),
    ]).toEqual([true, false, true])
  })

  // CONTROL: unsandboxed, the file's own state is still the verdict.
  it('leaves an unsandboxed verdict to the file', () => {
    expect(shellVerdict({ code: 127, command: './build.sh', cwd: dir, bins: [] })).toBe(
      `[vx] exit 127 is the shell's "not found": ./build.sh exists and is executable, and the shell still could not run it — check its #! line (/bin/sh)`,
    )
  })
})

// A hermetic task sees nothing outside its grants: `mkdir` on the host's
// PATH is not there inside, and "install it in this package" sent the
// reader after a tool every host has.
describe('a program a hermetic sandbox hides', () => {
  const hermetic = () => ({
    ...sandbox([dir]),
    config: { allowRead: [dir], allowWrite: [], hermetic: true },
  })
  const hidden = (f: string) => !sandboxReads(hermetic(), f)

  // Its own shell and `env` are always there: a script that ran, and ended
  // 127 itself, was told its `#!` interpreter is not.
  it('says nothing of an interpreter every hermetic task has', async () => {
    for (const [name, line] of [
      ['e.sh', '/usr/bin/env sh'],
      ['s.sh', '/bin/sh'],
    ] as const) {
      const file = path.join(dir, name)
      await writeFile(file, `#!${line}\nno-such-tool\n`)
      await chmod(file, 0o755)
      expect(
        shellVerdict({ code: 127, command: `./${name}`, cwd: dir, bins: [], hidden }),
      ).not.toContain('no sandbox grant')
    }
  })

  it('is named by its host path, with the grant that reads it', () => {
    const mkdirPath = Bun.which('mkdir')!
    expect(shellVerdict({ code: 127, command: 'mkdir -p dist', cwd: dir, bins: [], hidden })).toBe(
      `[vx] exit 127 is the shell's "command not found": mkdir is ${mkdirPath} on the host, but no sandbox grant reads it, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  // A redirect or `&&` leaves the command no one word, and vx reads no
  // output text to guess one: the shell's own line names it.
  it('names no word when the command is compound', () => {
    expect(
      shellVerdict({
        code: 127,
        command: 'mkdir -p dist && cp a dist',
        cwd: dir,
        bins: [],
        hidden,
      }),
    ).toContain(
      "a command in this task is not on this task's PATH, or no sandbox grant reads it — add it (or its directory) to exec.sandbox.allow.read",
    )
    // CONTROL: unsandboxed, no grant is named.
    expect(
      shellVerdict({ code: 127, command: 'mkdir -p dist && cp a dist', cwd: dir, bins: [] }),
    ).not.toContain('sandbox')
  })

  it('reads only what a grant holds, outside every denial too', () => {
    expect([
      sandboxReads(hermetic(), path.join(dir, 'build.sh')),
      sandboxReads(hermetic(), path.join(`${dir}-other`, 'tool.sh')),
    ]).toEqual([true, false])
  })
})

// A hermetic `vite build`: vite is in node_modules/.bin, its `#!/usr/bin/env
// node` finds no node, and the shell exits 127. The verdict said "vite is
// not on this task's PATH — install it", and nothing named the runtime.
describe('a found program whose runtime the sandbox hides', () => {
  let bin: string
  let rt: string
  beforeAll(async () => {
    bin = path.join(dir, 'node_modules', '.bin')
    rt = path.join(dir, 'opt-rt')
    await mkdir(bin, { recursive: true })
    await mkdir(rt, { recursive: true })
    await writeFile(path.join(bin, 'tool-a41'), '#!/usr/bin/env rt-a41\n')
    await chmod(path.join(bin, 'tool-a41'), 0o755)
    await writeFile(path.join(rt, 'rt-a41'), '#!/bin/sh\n')
    await chmod(path.join(rt, 'rt-a41'), 0o755)
  })
  const hidden = (f: string) => f.startsWith(`${rt}/`)

  it('names its #! runtime and where the host has it', () => {
    const saved = process.env['PATH']
    process.env['PATH'] = `${rt}${path.delimiter}${saved ?? ''}`
    try {
      expect(
        shellVerdict({ code: 127, command: 'tool-a41 build', cwd: dir, bins: [bin], hidden }),
      ).toBe(
        `[vx] exit 127 is the shell's "not found": tool-a41 is there, but its runtime rt-a41 is ${rt}/rt-a41 on the host, read by no sandbox grant, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
      )
    } finally {
      process.env['PATH'] = saved
    }
  })

  // The task's PATH is the one define sets: a runtime only there was looked
  // up on the host's, found nowhere, and the hint fell back to "install it".
  it('looks its #! runtime up on the PATH exec.env.define sets', () => {
    expect(
      shellVerdict({
        code: 127,
        command: 'tool-a41 build',
        cwd: dir,
        bins: [bin],
        hidden,
        definedPath: `${rt}${path.delimiter}/usr/bin:/bin`,
      }),
    ).toBe(
      `[vx] exit 127 is the shell's "not found": tool-a41 is there, but its runtime rt-a41 is ${rt}/rt-a41 on the host, read by no sandbox grant, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  // The shell runs the first copy the sandbox shows: one granted behind a
  // hidden copy earlier on PATH (`/usr/bin/python3` behind
  // `/usr/local/bin/python3`) ran, and the verdict named the hidden copy
  // as the program to grant.
  it('judges the copy the shell ran, past a hidden one earlier on PATH', async () => {
    const [hid, shown] = [path.join(dir, 'hid-b52'), path.join(dir, 'shown-b52')]
    for (const [d, line] of [
      [hid, '#!/bin/sh'],
      [shown, '#!/opt/no-such-b52/bin/rt'],
    ] as const) {
      await mkdir(d, { recursive: true })
      await writeFile(path.join(d, 'tool-b52'), `${line}\n`)
      await chmod(path.join(d, 'tool-b52'), 0o755)
    }
    expect(
      shellVerdict({
        code: 127,
        command: 'tool-b52 build',
        cwd: dir,
        bins: [],
        hidden: (f) => f.startsWith(`${hid}/`),
        definedPath: `${hid}${path.delimiter}${shown}`,
      }),
    ).toBe(
      `[vx] exit 127 is the shell's "not found": tool-b52 is ${shown}/tool-b52, but its #! interpreter /opt/no-such-b52/bin/rt does not exist — install it, or put it on PATH`,
    )
  })

  it('still says "not on PATH" when the runtime is visible and there', () => {
    const saved = process.env['PATH']
    process.env['PATH'] = `${rt}${path.delimiter}${saved ?? ''}`
    try {
      expect(
        shellVerdict({
          code: 127,
          command: 'tool-a41 build',
          cwd: dir,
          bins: [bin],
          hidden: () => false,
        }),
      ).toContain('tool-a41 is not on this task')
    } finally {
      process.env['PATH'] = saved
    }
  })
})

// No sandbox: `vite` is installed, node is not. The shell's 127 is env's, and
// the verdict said "vite is not on this task's PATH — install it".
describe('a found program whose #! interpreter is missing', () => {
  let bin: string
  beforeAll(async () => {
    bin = path.join(dir, 'nm-bin')
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(bin, 'viaenv-a41'), '#!/usr/bin/env no-runtime-a41\n')
    await writeFile(path.join(bin, 'abs-a41'), '#!/opt/no-such-a41/bin/node\n')
    await chmod(path.join(bin, 'viaenv-a41'), 0o755)
    await chmod(path.join(bin, 'abs-a41'), 0o755)
  })

  it('names the runtime its #!/usr/bin/env line asks for', () => {
    expect(
      shellVerdict({
        code: 127,
        command: 'viaenv-a41 build',
        cwd: dir,
        bins: [bin],
      }),
    ).toBe(
      `[vx] exit 127 is the shell's "not found": viaenv-a41 is ${bin}/viaenv-a41, but its #! line runs no-runtime-a41, which is not on this task's PATH — install it, or put it on PATH`,
    )
  })

  it('names an absolute interpreter that does not exist', () => {
    expect(shellVerdict({ code: 127, command: 'abs-a41', cwd: dir, bins: [bin] })).toBe(
      `[vx] exit 127 is the shell's "not found": abs-a41 is ${bin}/abs-a41, but its #! interpreter /opt/no-such-a41/bin/node does not exist — install it, or put it on PATH`,
    )
  })
})

// A project's `.venv/bin/pytest` granted alone: its `#!` names the venv's own
// python, which no grant reads. The verdict said "check its #! line" and
// named no grant.
describe('a script whose absolute #! interpreter the sandbox hides', () => {
  let venv: string
  beforeAll(async () => {
    venv = path.join(dir, 'venv-a42', 'bin')
    await mkdir(venv, { recursive: true })
    await writeFile(path.join(venv, 'python3'), '\x7fELF')
    await writeFile(path.join(venv, 'pytest'), `#!${venv}/python3\nimport pytest\n`)
    await chmod(path.join(venv, 'python3'), 0o755)
    await chmod(path.join(venv, 'pytest'), 0o755)
  })
  const hidden = (f: string) => f === path.join(venv, 'python3')

  it('names the interpreter when the command is a path', () => {
    expect(
      shellVerdict({ code: 127, command: 'venv-a42/bin/pytest -q', cwd: dir, bins: [], hidden }),
    ).toBe(
      `[vx] exit 127 is the shell's "not found": venv-a42/bin/pytest exists, but its #! interpreter ${venv}/python3 is read by no sandbox grant, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  it('names the interpreter when the command is found on PATH', () => {
    expect(shellVerdict({ code: 127, command: 'pytest -q', cwd: dir, bins: [venv], hidden })).toBe(
      `[vx] exit 127 is the shell's "not found": pytest is there, but its #! interpreter ${venv}/python3 is read by no sandbox grant, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  // A hermetic task: the venv's link is granted, the python it names is not.
  it('names the target of an interpreter link the sandbox hides', async () => {
    const host = path.join(dir, 'host-a43')
    const bin = path.join(dir, 'venv-a43', 'bin')
    await mkdir(host, { recursive: true })
    await mkdir(bin, { recursive: true })
    await writeFile(path.join(host, 'python3'), '\x7fELF')
    await chmod(path.join(host, 'python3'), 0o755)
    await symlink(path.join(host, 'python3'), path.join(bin, 'python3'))
    await writeFile(path.join(bin, 'pytest'), `#!${bin}/python3\n`)
    await chmod(path.join(bin, 'pytest'), 0o755)
    const behind = (f: string) => f.startsWith(`${host}/`) || f === path.join(bin, 'python3')
    expect(
      shellVerdict({
        code: 127,
        command: 'venv-a43/bin/pytest',
        cwd: dir,
        bins: [],
        hidden: behind,
      }),
    ).toBe(
      `[vx] exit 127 is the shell's "not found": venv-a43/bin/pytest exists, but its #! interpreter ${bin}/python3 is a link to ${host}/python3, which no sandbox grant reads, so inside the sandbox it is not there — add it (or its directory) to exec.sandbox.allow.read`,
    )
  })

  it('leaves an interpreter the sandbox reads to the file (control)', () => {
    expect(
      shellVerdict({
        code: 127,
        command: 'venv-a42/bin/pytest -q',
        cwd: dir,
        bins: [],
        hidden: () => false,
      }),
    ).toContain('check its #! line')
  })
})

// The shell runs the first copy the sandbox shows, so its 127 is the command's own.
it('a program behind a hidden copy of it is not missing', async () => {
  const bins = [path.join(dir, 'one'), path.join(dir, 'two')]
  for (const b of bins) {
    await mkdir(b)
    await writeFile(path.join(b, 'vxtool'), '#!/bin/sh\nexit 127\n')
    await chmod(path.join(b, 'vxtool'), 0o755)
  }
  const missing = (hidden?: (f: string) => boolean) =>
    programMissing({ code: 127, command: 'vxtool', cwd: dir, bins, hidden })
  expect(missing()).toBe(false)
  expect(missing((f) => f.startsWith(bins[0]!))).toBe(false)
  expect(missing((f) => f.startsWith(dir))).toBe(true)
})
