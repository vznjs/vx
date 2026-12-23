// A group, or a project's no-op `build`, stands for what is under it. Walked
// path by path, 24 packages that each depend on a few before them took
// seconds and 28 took all memory: every walk goes by task.
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { vx } from './helpers/vx.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const N = 40
let root = ''
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
const before = (i: number): string[] =>
  [i - 1, i - 2, i - 3].filter((j) => j >= 0).map((j) => `p${String(j)}`)
const kinds = {
  'groups of groups': (i: number) =>
    `{ tasks: { build: { dependsOn: [${before(i)
      .map((p) => `'${p}#build'`)
      .join(', ')}] } } }`,
  "no-op builds behind each other's": () =>
    `{ tasks: { build: { dependsOn: ['^build'], inputs: { files: ['src/**'] } } } }`,
  'packages that declare no build': () => `{ tasks: { other: { exec: { command: 'true' } } } }`,
}

it.each(Object.entries(kinds))(
  '%s: a run of 40 ends at once',
  async (_name, config) => {
    const edges = Object.fromEntries(Array.from({ length: N }, (_, i) => [`p${i}`, before(i)]))
    root = await makeWorkspace({
      prefix: 'vx-diamonds-',
      edges: { ...edges, app: [`p${N - 1}`, `p${N - 2}`] },
    })
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        addProject(root, `p${i}`, {
          config: `export default ${config(i)}`,
          files: { 'src/a': `${i}\n` },
        }),
      ),
    )
    const last = [N - 1, N - 2].map((i) => `'p${i}#build'`).join(', ')
    const cached = `inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true`
    const app = await addProject(root, 'app', {
      config: `export default { tasks: {
      gen: { dependsOn: [${last}], exec: { command: 'true' }, inputs: { files: ['src/**'] } },
      build: { dependsOn: ['gen', ${last}], exec: { command: 'mkdir -p dist && cp src/a dist/a' }, ${cached} } } }`,
      files: { 'src/a': 'a\n' },
    })
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')
    for (const args of [
      ['run', 'app#build'],
      ['run', 'app#build'],
      ['run', 'app#build', '--dry'],
    ]) {
      const r = await vx(root, args)
      expect(r.code, r.text).toBe(0)
    }
    await writeFile(path.join(app, 'src/a'), 'b\n')
    expect((await vx(root, ['run', 'app#build'])).code).toBe(0)
  },
  30_000,
)

it.each(["no-op builds behind each other's", 'packages that declare no build'] as const)(
  '%s: 40 cached builds put back end at once',
  async (name) => {
    const edges = Object.fromEntries(Array.from({ length: N }, (_, i) => [`p${i}`, before(i)]))
    root = await makeWorkspace({ prefix: 'vx-diamonds-', edges })
    const under = name.startsWith('no-op')
      ? `build: { dependsOn: ['^build'], inputs: { files: ['src/**'] } },`
      : ''
    // One uncached task below: what is built on it is put back only once it ended.
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        addProject(root, `p${i}`, {
          config: `export default { tasks: { ${under}
            gen: { exec: { command: 'true' }, inputs: { files: ['src/**'] } },
            types: { dependsOn: ['^build', 'gen'], exec: { command: 'mkdir -p dist && cp src/a dist/a' },
              inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
          files: { 'src/a': `${i}\n` },
        }),
      ),
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndist/\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'fixture')
    const last = path.join(root, 'packages', `p${N - 1}`)
    expect((await vx(root, ['run', `p${N - 1}#types`])).code).toBe(0)
    await rm(path.join(last, 'dist'), { recursive: true })
    const r = await vx(root, ['run', `p${N - 1}#types`])
    expect(r.code, r.text).toBe(0)
    expect(r.text).toContain('1↓')
  },
  30_000,
)
