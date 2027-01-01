// Files change, move and come back at random moments while a run builds from
// them. Whatever a run answered, the next quiet one over the same files must
// leave the outputs those files make: nothing wrong was ever saved.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it } from 'bun:test'
import { run } from './helpers/orchestrator.js'
import { addProject, gitIn, makeWorkspace } from './helpers/workspace.js'

const ROUNDS = 6
const SEEDS = [1, 2, 3]
const FILES = ['a', 'b', 'c']
const DEPS: Record<string, string[]> = { core: [], lib: ['core'], app: ['lib'] }
const NAMES = Object.keys(DEPS)
const quiet = {
  status: () => {},
  taskStdout: () => {},
  taskStderr: () => {},
  taskComplete: () => {},
}

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

/** Each file on its own, with time between: an edit can fall between any two reads. */
const command = (name: string): string =>
  [
    `mkdir -p dist && : > dist/o && touch ../../.vx/cache/on-${name}`,
    ...FILES.map((f) => `cat src/${f} >> dist/o && sleep 0.015`),
    ...DEPS[name]!.map((d) => `cat ../${d}/dist/o >> dist/o`),
  ].join(' && ')

for (const seed of SEEDS)
  it(`no order of events saves a wrong result (seed ${seed})`, async () => {
    let x = seed * 7919 + 1
    const rnd = (n: number): number => {
      x = (x * 1103515245 + 12345) & 0x7fffffff
      return (x >> 8) % n
    }
    const root = await makeWorkspace({
      prefix: 'vx-chaos-',
      edges: { lib: ['core'], app: ['lib'] },
    })
    roots.push(root)
    const src = (p: string, f = ''): string => path.join(root, 'packages', p, 'src', f)
    for (const name of NAMES)
      await addProject(root, name, {
        config: `export default { tasks: { build: { dependsOn: ['^build'], exec: { command: ${JSON.stringify(command(name))} },
          inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } } }`,
        files: Object.fromEntries(FILES.map((f) => [`src/${f}`, `${name}${f}0\n`])),
      })
    writeFileSync(path.join(root, '.gitignore'), '.vx/cache/\ndist/\n')
    const git = gitIn(root)
    git('add', '-A')
    git('commit', '-q', '-m', 'main')
    const aFile = (): string => src(NAMES[rnd(3)]!, FILES[rnd(3)]!)
    const away = (q: string): string => path.join(root, '.vx', 'cache', `away-${path.basename(q)}`)
    const pause = (): Promise<void> => Bun.sleep(2 + rnd(40))
    const ops: Record<string, () => Promise<void>> = {
      'an edit undone, its date put back': async () => {
        const q = aFile()
        const was = readFileSync(q)
        const { atimeMs, mtimeMs } = statSync(q)
        writeFileSync(q, `xx${was.toString().slice(2)}`)
        await pause()
        writeFileSync(q, was)
        utimesSync(q, atimeMs / 1000, mtimeMs / 1000)
      },
      'an edit that stays': async () => writeFileSync(aFile(), `stays${rnd(1e6)}\n`),
      'a folder swapped and put back': async () => {
        const d = path.join(root, 'packages', NAMES[rnd(3)]!, 'src')
        renameSync(d, away(d))
        mkdirSync(d)
        for (const f of FILES) writeFileSync(path.join(d, f), `other${f}\n`)
        await pause()
        rmSync(d, { recursive: true })
        renameSync(away(d), d)
      },
      'a file swapped and put back': async () => {
        const q = aFile()
        renameSync(q, away(q))
        writeFileSync(q, 'swapped\n')
        await pause()
        renameSync(away(q), q)
      },
      'a stash and its pop': async () => {
        git('stash', '-q')
        await pause()
        git('stash', 'pop', '-q')
      },
      nothing: async () => {},
    }
    const sources = (): string[] =>
      NAMES.flatMap((p) => FILES.map((f) => readFileSync(src(p, f), 'utf8')))
    const built = (): string[] =>
      NAMES.map((p) => readFileSync(path.join(root, 'packages', p, 'dist/o'), 'utf8'))
    const made = ([ca, cb, cc, la, lb, lc, aa, ab, ac]: string[]): string[] => {
      const core = `${ca}${cb}${cc}`
      const lib = `${la}${lb}${lc}${core}`
      return [core, lib, `${aa}${ab}${ac}${lib}`]
    }
    const go = (): ReturnType<typeof run> => run({ cwd: root, tasks: ['build'], log: quiet })

    for (let round = 0; round < ROUNDS; round++) {
      // Something to build.
      for (let i = 0; i <= rnd(2); i++) writeFileSync(aFile(), `v${round}.${i}\n`)
      const before = sources()
      const name = Object.keys(ops)[rnd(6)]!
      // At a moment of a task's command, or in the run's last steps when it was a hit.
      const on = path.join(root, '.vx/cache', `on-${NAMES[rnd(3)]!}`)
      rmSync(on, { force: true })
      let over = false
      const running = go().finally(() => (over = true))
      while (!over && !existsSync(on)) await Bun.sleep(1)
      await Bun.sleep(rnd(50))
      await ops[name]!()
      const { ok } = await running
      const where = `seed ${seed}, round ${round}: ${name}`
      // One nobody disturbed passes.
      if (name === 'nothing') expect([where, ok]).toEqual([where, true])
      const next = await go()
      expect([where, next.ok, built()]).toEqual([where, true, made(sources())])
      NAMES.forEach((p, i) =>
        FILES.forEach((f, j) => {
          if (sources()[i * 3 + j] !== before[i * 3 + j])
            writeFileSync(src(p, f), before[i * 3 + j]!)
        }),
      )
      const back = await go()
      expect([`${where}, then back`, back.ok, built()]).toEqual([
        `${where}, then back`,
        true,
        made(before),
      ])
    }
  }, 60_000)
