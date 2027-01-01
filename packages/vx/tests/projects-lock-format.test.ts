// `.vx/projects.lock` v11: every distinct task once under a pointer that is
// the hash of its JSON, the JSON under its first holder, so git merges edits
// to different projects and the same projects lock to the same text.

import { afterEach, beforeEach, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ProjectConfig } from '../src/config.js'
import {
  LOCKFILE_VERSION,
  type Lockfile,
  type LockedProject,
  lockfileWrite,
  readLockfile,
} from '../src/workspace/index.js'

let root: string
beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'vx-lock-format-'))
  await mkdir(path.join(root, '.vx'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const lint = { cache: true, exec: { command: 'oxlint' }, inputs: { files: ['**/*'] } }
const build = { cache: true, exec: { command: 'vite build' }, inputs: { files: ['src/**'] } }
const test = { cache: true, exec: { command: 'vitest run' }, inputs: { files: ['src/**'] } }

const project = (
  name: string,
  tasks: Record<string, unknown>,
  extra: Partial<LockedProject> = {},
) => ({ name, file: 'vx.config.ts', config: { tasks } as ProjectConfig, ...extra }) as LockedProject

const lock = (projects: Record<string, LockedProject>): Lockfile => ({
  version: LOCKFILE_VERSION,
  projects,
})

/** Writes `l` over whatever lock is there, as `vx lock` does; its text. */
const write = (l: Lockfile): string => {
  const w = lockfileWrite(root, l)
  writeFileSync(w.file, w.text)
  return String(w.text)
}

const base = () =>
  lock({
    'packages/ui': project('@acme/ui', { test, build, lint }),
    'apps/web': project('@acme/web', { lint, build }),
  })

it('writes the header, then each project with its task names, pointers, and each JSON under its first holder', () => {
  const text = write(base())
  const lines = text.trimEnd().split('\n')
  expect(lines[0]).toBe(`{"version":${LOCKFILE_VERSION}}`)
  const pointers = lines.filter((l) => l.startsWith('#'))
  expect(pointers.every((p) => /^#[0-9a-z]{7}$/.test(p))).toBe(true)
  // Three distinct tasks: three JSON lines, each right under a pointer.
  const bodies = lines.flatMap((l, i) => (i > 0 && l.startsWith('{') ? [i] : []))
  expect(bodies.length).toBe(3)
  expect(bodies.every((i) => lines[i - 1]!.startsWith('#'))).toBe(true)
  // No bigger than a pool: header, two names, five task and pointer lines, three JSON.
  expect(lines.length).toBe(16)
  // Tasks in name order; `vx.config.ts` is the file a line leaves out.
  const ui = lines.indexOf('@acme/ui\t{"path":"packages/ui"}')
  const web = lines.indexOf('@acme/web\t{"path":"apps/web"}')
  expect(Math.min(ui, web)).toBe(1)
  const own = lines.slice(ui + 1, ui < web ? web : undefined)
  expect(own.filter((l) => l.startsWith('\t'))).toEqual([
    '\tbuild\tso63',
    '\tlint\tso63',
    '\ttest\tso63',
  ])
})

it('orders projects by the hash of their name, so two new ones seldom land side by side', () => {
  const names = Array.from({ length: 40 }, (_, i) => `p${String(i).padStart(2, '0')}`)
  const text = write(
    lock(Object.fromEntries(names.map((n) => [`packages/${n}`, project(n, { lint })]))),
  )
  const order = text
    .split('\n')
    .filter((l) => /^p\d\d\t/.test(l))
    .map((l) => l.slice(0, 3))
  expect(order).not.toEqual(names)
  expect([...order].sort()).toEqual(names)
  const h = (n: string) => Bun.hash.xxHash3(n)
  expect(order.every((n, i) => i === 0 || h(order[i - 1]!) < h(n))).toBe(true)
})

it('reads back every entry as written: file, by, other config keys, no tasks, odd names', async () => {
  const l = lock({
    'packages/ui': project('@acme/ui', { test, build, lint }),
    'packages/mjs': project('mjs', { lint }, { file: 'vx.config.mjs' }),
    'packages/added': {
      name: 'added',
      by: '@vzn/vx-migrate',
      config: { tasks: { lint } } as ProjectConfig,
    },
    'packages/bare': { name: 'bare' },
    'packages/tags': project(
      'tags',
      { lint },
      { config: { tags: ['x'], tasks: { lint } } as ProjectConfig },
    ),
    'packages/none': project('none', {}),
    'packages/odd': project('#odd\tname', { '"q"': lint, 'a\tb': build }),
  })
  write(l)
  const read = await readLockfile(root)
  expect(Bun.deepEquals(read!.projects, l.projects, true)).toBe(true)
  expect(read!.projects['packages/bare']).toEqual({ name: 'bare' })
  expect(read!.projects['packages/added']!.file).toBeUndefined()
})

it('gives an edited task the pointer of its new JSON, in each line that holds it, and writes that JSON once', () => {
  const before = write(base())
  const lint2 = { ...lint, exec: { command: 'oxlint --deny-warnings' } }
  const after = write(
    lock({
      'packages/ui': project('@acme/ui', { test, build, lint: lint2 }),
      'apps/web': project('@acme/web', { lint: lint2, build }),
    }),
  )
  const a = new Set(before.split('\n')),
    b = after.split('\n')
  const added = b.filter((l) => !a.has(l))
  // The new pointer on both projects' lint lines, and its JSON under the first.
  expect(added.length).toBe(3)
  expect(added.filter((l) => l === added[0]).length).toBe(2)
  expect(added).toContain(JSON.stringify(lint2))
})

it('moves only the edited project to a new pointer when the others keep the old task', () => {
  const before = write(base())
  const lint2 = { ...lint, exec: { command: 'oxlint --deny-warnings' } }
  const after = write(
    lock({
      'packages/ui': project('@acme/ui', { test, build, lint }),
      'apps/web': project('@acme/web', { lint: lint2, build }),
    }),
  )
  const a = new Set(before.split('\n')),
    b = after.split('\n')
  const added = b.filter((l) => !a.has(l))
  // Web's new lint pointer and its JSON.
  expect(added.length).toBe(2)
  expect(added).toContain(JSON.stringify(lint2))
  expect([...a].filter((l) => !b.includes(l))).toEqual([
    // web's old lint pointer line: the same text as ui's, so only one goes.
  ])
})

it('drops a pointer no task holds any more, and shares one whose task another project adds', () => {
  write(base())
  const text = write(
    lock({
      'packages/ui': project('@acme/ui', { build, lint }),
      'apps/web': project('@acme/web', { lint, build }),
      'apps/docs': project('@acme/docs', { build }),
    }),
  )
  expect(text).not.toContain(JSON.stringify(test))
  expect(text.split('\n').filter((l) => l === JSON.stringify(build)).length).toBe(1)
})

it('writes the same text for the same projects from no lock, and again over itself', () => {
  const once = write(base())
  expect(write(base())).toBe(once)
  rmSync(path.join(root, '.vx/projects.lock'))
  expect(write(base())).toBe(once)
})

// A project line held its config's keys as written, so a reorder moved
// the line, a diff to review, and --affected took the project.
it('writes one text for a project config however its keys are ordered', () => {
  const at = (config: object) =>
    write(lock({ app: { name: 'app', file: 'vx.config.ts', config: config as ProjectConfig } }))
  expect(at({ tags: ['t'], name: 'app', tasks: { build } })).toBe(
    at({ tasks: { build }, name: 'app', tags: ['t'] }),
  )
})

const merge = (ours: string, baseText: string, theirs: string) => {
  const f = (n: string, t: string) => {
    const p = path.join(root, n)
    writeFileSync(p, t)
    return p
  }
  const r = spawnSync('git', ['merge-file', '-p', f('o', ours), f('b', baseText), f('t', theirs)], {
    encoding: 'utf8',
  })
  return { clean: r.status === 0, text: r.stdout }
}

// Each edit sits under its own project, unchanged lines between them, so
// git merges both.
it('git merges two branches that edit tasks of different projects', async () => {
  const b0 = lock({
    'packages/ui': project('@acme/ui', { build: { ...build, description: 'ui' }, lint }),
    'apps/web': project('@acme/web', { build: { ...build, description: 'web' }, lint }),
  })
  const start = write(b0)
  const edit = (dir: string, description: string): Lockfile => {
    const l = structuredClone(b0)
    const t = l.projects[dir]!.config!.tasks! as Record<string, Record<string, unknown>>
    t['build'] = { ...t['build'], description }
    return l
  }
  const ours = write(edit('packages/ui', 'ui3'))
  const theirs = write(edit('apps/web', 'web2'))
  const m = merge(ours, start, theirs)
  expect(m.clean).toBe(true)
  writeFileSync(path.join(root, '.vx/projects.lock'), m.text)
  const read = (await readLockfile(root))!.projects
  const d = (dir: string) =>
    (read[dir]!.config!.tasks!['build'] as { description: string }).description
  expect([d('packages/ui'), d('apps/web')]).toEqual(['ui3', 'web2'])
})

// Markers inside a project's task lines failed its entry first, and the
// refusal called the entry malformed, not the merge that broke it.
it("names a merge conflict inside a project's task lines as the merge conflict", async () => {
  const text = write(base())
  const lines = text.split('\n')
  // Right under a project line: the project reads as one with no tasks.
  const at = lines.indexOf('@acme/ui\t{"path":"packages/ui"}') + 1
  lines.splice(at, 0, '<<<<<<< ours', '\tzz', '#aaaaaaa', '=======')
  lines.splice(lines.indexOf('\ttest') + 3, 0, '>>>>>>> theirs')
  writeFileSync(path.join(root, '.vx/projects.lock'), lines.join('\n'))
  await expect(readLockfile(root)).rejects.toThrow('holds a git merge conflict')
})

it('reads a lock a merge left conflicted as one to re-lock', async () => {
  const text = write(base())
  const lines = text.split('\n')
  lines.splice(3, 0, '<<<<<<< ours', '=======', '>>>>>>> theirs')
  writeFileSync(path.join(root, '.vx/projects.lock'), lines.join('\n'))
  await expect(readLockfile(root)).rejects.toThrow('merge conflict')
})

it('refuses a task line with no pointer, and a pointer no line defines', async () => {
  const text = write(base())
  const p = path.join(root, '.vx/projects.lock')
  const lines = text.trimEnd().split('\n')
  // The last task's name line, and its pointer line above it (and the JSON under that, if any).
  const t = lines.length - 1
  const ptr = lines[t - 1]!.startsWith('{') ? t - 2 : t - 1
  writeFileSync(p, `${[...lines.slice(0, ptr), lines[t]].join('\n')}\n`)
  await expect(readLockfile(root)).rejects.toThrow('run `vx lock`')
  writeFileSync(p, `${[...lines.slice(0, ptr), '#zzzzzzz', lines[t]].join('\n')}\n`)
  await expect(readLockfile(root)).rejects.toThrow('#zzzzzzz')
  expect(readFileSync(p, 'utf8')).toContain('#zzzzzzz')
})

// A pointer names its JSON, so no clean merge can give a task a body
// neither branch wrote for it: it conflicts, refuses as a pointer no line
// defines, or reads each branch's task.
const settles = async (
  ours: string,
  start: string,
  theirs: string,
  expected: Record<string, unknown>,
) => {
  const m = merge(ours, start, theirs)
  if (!m.clean) return
  writeFileSync(path.join(root, '.vx/projects.lock'), m.text)
  const read = await readLockfile(root).catch((e: Error) => e)
  if (read instanceof Error) return expect(read.message).toContain('vx lock')
  for (const [dir, tasks] of Object.entries(expected))
    expect(read!.projects[dir]!.config!.tasks as unknown).toEqual(tasks)
}

it('never merges a task added on one branch onto the body another branch edited', async () => {
  const others = Object.fromEntries(
    ['a', 'b', 'c', 'd', 'e'].map((n) => [`packages/${n}`, project(n, { lint, test })]),
  )
  const b0 = lock({ ...others, 'packages/ui': project('@acme/ui', { build }) })
  const start = write(b0)
  const built = { ...build, description: 'x' }
  const ours = write(lock({ ...others, 'packages/ui': project('@acme/ui', { build: built }) }))
  const theirs = write(lock({ ...b0.projects, 'apps/api': project('@acme/api', { build }) }))
  await settles(ours, start, theirs, {
    'packages/ui': { build: built },
    'apps/api': { build },
  })
})

it('never merges a task added on one branch onto a body the other branch dropped', async () => {
  const b0 = lock({
    'packages/ui': project('@acme/ui', { build }),
    'apps/web': project('@acme/web', { lint }),
  })
  const start = write(b0)
  const ours = write(
    lock({ 'packages/ui': project('@acme/ui', {}), 'apps/web': b0.projects['apps/web']! }),
  )
  const theirs = write(lock({ ...b0.projects, 'apps/web': project('@acme/web', { lint, build }) }))
  await settles(ours, start, theirs, { 'apps/web': { build, lint } })
})

it('refuses a pointer cut short, or one defined twice with different JSON, so a reader sees the body a task gets', async () => {
  const p = path.join(root, '.vx/projects.lock')
  const head = `{"version":${LOCKFILE_VERSION}}`
  const lines = [head, 'app\t{"path":"app"}', '#abc', '{"x":1}', '\tbuild']
  writeFileSync(p, `${lines.join('\n')}\n`)
  await expect(readLockfile(root)).rejects.toThrow('run `vx lock`')
  const twice = [
    head,
    'app\t{"path":"app"}',
    '#aaaaaaa',
    JSON.stringify(build),
    '\tbuild',
    '#aaaaaaa',
    JSON.stringify(lint),
    '\tlint',
  ]
  writeFileSync(p, `${twice.join('\n')}\n`)
  await expect(readLockfile(root)).rejects.toThrow('run `vx lock`')
})

it('a `__proto__` project or task reads back as an entry, never the prototype', async () => {
  // JSON.parse makes `__proto__` an own key, as a config's evaluation can.
  const projects = JSON.parse(
    JSON.stringify({
      a: project('a', { PROTO: build, build }),
      PROTO: project('p', { lint }),
    }).replace(/"PROTO"/g, '"__proto__"'),
  ) as Record<string, LockedProject>
  writeFileSync(path.join(root, '.vx/projects.lock'), lockfileWrite(root, lock(projects)).text)
  const read = (await readLockfile(root))!
  expect(Object.getPrototypeOf(read.projects)).toBe(Object.prototype)
  expect(Object.keys(read.projects).sort()).toEqual(['__proto__', 'a'])
  expect(Object.hasOwn(read.projects['a']!.config!.tasks!, '__proto__')).toBe(true)
  expect(Object.getPrototypeOf(read.projects['a']!.config!.tasks!)).toBe(Object.prototype)
  expect(({} as Record<string, unknown>)['exec']).toBeUndefined()
})

it('a lock a merge or a hand edit broke reads as VX_E_LOCK, never another error', async () => {
  const written = lockfileWrite(
    root,
    lock({
      a: project('a', { build, lint, '"q': test }),
      'b/c': project('#b', { build }, { file: 'vx.config.mjs' }),
      d: { name: 'd', by: 'plug', config: { tasks: { t: lint } } as ProjectConfig },
    }),
  ).text
  const text = typeof written === 'string' ? written : new TextDecoder().decode(written)
  const lines = text.split('\n')
  // Seeded: a failure names the same edit on every run.
  let seed = 7
  const rnd = (k: number): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed % k
  }
  const wrong: string[] = []
  for (let i = 0; i < 1500; i++) {
    const ls = [...lines]
    const at = rnd(ls.length)
    const s = ls[at]!
    const p = rnd(s.length + 1)
    switch (rnd(5)) {
      case 0:
        ls.splice(at, 1)
        break
      case 1:
        ls.splice(at, 0, ls[rnd(ls.length)]!)
        break
      case 2: {
        const b = rnd(ls.length)
        ;[ls[at], ls[b]] = [ls[b]!, s]
        break
      }
      case 3:
        ls[at] = s.slice(0, p) + '\t#"{\n'[rnd(5)]! + s.slice(p)
        break
      default:
        ls[at] = s.slice(0, p) + s.slice(p + 1)
    }
    writeFileSync(path.join(root, '.vx/projects.lock'), ls.join('\n'))
    try {
      const read = await readLockfile(root)
      for (const [dir, p] of Object.entries(read?.projects ?? {}))
        for (const t of Object.values(p.config?.tasks ?? {}))
          if (typeof t !== 'object' || t === null || dir.startsWith('/') || dir.includes('..'))
            wrong.push(ls.join('\n'))
    } catch (err) {
      if ((err as { code?: string }).code !== 'VX_E_LOCK')
        wrong.push(`${String(err)}\n${ls.join('\n')}`)
    }
  }
  expect(wrong.slice(0, 1)).toEqual([])
})
