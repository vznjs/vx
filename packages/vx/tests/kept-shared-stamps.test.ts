// A later step that writes the first one's pages again (a stamp), not adds its own beside them.
import { statSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { build, change, gz, js, lib, start } from './helpers/joined-steps.js'
import { app, dist, holds, removeEach, root, src, TIMEOUT } from './helpers/kept-shared-dist.js'
import { vx } from './helpers/vx.js'

removeEach()

/** `task` behind one that writes `src/list` anew: only the key of that one tells of a new list. */
const ofAnother = (task: string): string =>
  `names: { exec: { command: 'mkdir -p out; cp src/list out/' }, inputs: { files: ['src/list'] },
    outputs: { files: ['out/**'] }, cache: true }, ${task
      .replaceAll('src/list', 'out/list')
      .replace("['js']", "['js', 'names']")
      .replace("'src/**'", '')}`

const stampOf = (text: string): string =>
  `for f in dist/*; do grep -q ${text} $f || echo ${text} >> $f; done`
/** Goes by its record beside `dist` alone, as `tsc --build` does. */
const byRecord =
  'mkdir -p dist rec; for f in lib/*; do cmp -s $f rec/$(basename $f) || { cp $f dist/; cp $f rec/; }; done'
/** Looks at the first line of each page. */
const COPY =
  'mkdir -p dist; for f in lib/*; do head -1 dist/$(basename $f) 2>/dev/null | cmp -s $f - || cp $f dist/; done'
const alsoRec = (task: string): string => task.replace("['dist/**']", "['dist/**', 'rec/**']")

it.each([true, false])(
  'pages the last step stamps are in its entry after a build as one step (that one clears: %p)',
  async (clears) => {
    const compile = COPY
    const stamp = 'for f in dist/*; do grep -q made $f || echo made >> $f; done'
    const two = `${js(compile)}, ${gz(stamp)}`
    await start(two)
    await build('gz')
    const joined = js(`${compile}; ${stamp}`, true)
    await change(clears ? joined.replace(', clean: false', '') : joined)
    await lib('y', 'y1')
    // The first build says that the pages hold the work of a step that is gone.
    for (let i = 0; i < 2; i++) await build('js')
    await change(two)
    expect(await build('gz')).toContain('1 not saved')
    for (let i = 0; i < 2; i++) {
      await rm(path.join(app, 'dist'), { recursive: true })
      expect(await build('gz')).not.toContain('not saved')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y1\nmade'])
    }
    // Another command of the first step alone: its stamped pages leave no doubt.
    await change(`${js(`${compile}; true`)}, ${gz(stamp)}`)
    await src('one', 'b1')
    expect(await build('gz')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page two steps stamp is in no doubt after another command of the first',
  async () => {
    const compile = COPY
    const last = gz(stampOf('last')).replace('gz:', 'last:').replace("['js']", "['gz']")
    const three = (first: string): string => `${js(first)}, ${gz(stampOf('made'))}, ${last}`
    await start(three(compile))
    await build('last')
    await change(js(compile))
    await lib('z')
    await build('js')
    await change(three(compile))
    await build('last')
    await change(three(`${compile}; true`))
    expect(await build('last')).not.toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page in doubt stays when the same is run again',
  async () => {
    // Writes each page again, whether or not it has its stamp.
    const again = 'for f in dist/*; do (head -1 $f; echo made) > .t; cp .t $f; done; rm -f .t'
    const two = `${alsoRec(js(byRecord, true))}, ${gz(again)}`
    await start(two)
    await build('gz')
    const joined = js(`${byRecord}; ${again}`, true).replace('js:', 'gz:')
    await change(alsoRec(joined))
    await lib('z')
    await build('gz')
    await change(two)
    await lib('x', 'x1')
    for (let i = 0; i < 3; i++) {
      expect(await build('gz')).toContain('not saved')
      expect(await dist()).toEqual(['x', 'y', 'z'])
    }
  },
  TIMEOUT,
)

it.each(['echo', 'printf'])(
  'a hit that names a page no longer leaves it where a step not cached made it (stamp taken off with %s)',
  async (off) => {
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    const stamp = `for f in dist/*; do n=$(basename $f); if grep -q $n src/list; then grep -q made $f || echo made >> $f; elif grep -q made $f; then ${off} \${n}0 > $f; fi; done`
    await start(`${alsoRec(js(byRecord)).replace(", 'src/**'", '')}, ${gz(stamp)}`)
    await list('x')
    await build('gz')
    // From here on as on another machine.
    for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    await list('x y')
    await build('gz')
    await list('x')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
    }
  },
  TIMEOUT,
)

it(
  'a stamp the step never takes off is not saved over the entry a hit had',
  async () => {
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    const stamp =
      'for f in dist/*; do grep -q $(basename $f) src/list || continue; grep -q made $f || echo made >> $f; done'
    await start(`${alsoRec(js(byRecord)).replace(", 'src/**'", '')}, ${ofAnother(gz(stamp))}`)
    const anew = async (): Promise<void> => {
      for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
    }
    await list('x')
    await build('gz')
    await anew()
    await list('x y')
    await build('gz')
    await list('x')
    expect(await build('gz')).toContain(
      'packages/app/dist/y is of an earlier build: the next one starts clean',
    )
    for (let i = 0; i < 2; i++) {
      expect(await build('gz')).not.toContain('not saved')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
    }
    // The entry too.
    await anew()
    await build('gz')
    expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
  },
  TIMEOUT,
)

it(
  'a page in doubt stays beside a file the later step writes each time',
  async () => {
    const again =
      'for f in dist/?; do (head -1 $f; echo made) > .t; cp .t $f; done; rm -f .t; date +%N > dist/log'
    const two = `${js(byRecord, true)}, ${gz(again)}`
    await start(two)
    await build('gz')
    await change(js(`${byRecord}; ${again}`, true).replace('js:', 'gz:'))
    await lib('z')
    await build('gz')
    await change(two)
    await lib('x', 'x1')
    for (let i = 0; i < 3; i++) {
      expect(await build('gz')).toContain('not saved')
      expect(await dist()).toEqual(['log', 'x', 'y', 'z'])
    }
  },
  TIMEOUT,
)

it(
  'stamped pages are in doubt after a build as one step though the first step ran twice before',
  async () => {
    const two = `${js(COPY)}, ${gz(stampOf('made'))}`
    await start(two)
    for (let i = 0; i < 2; i++) await build('gz')
    await change(js(`${COPY}; ${stampOf('made')}`, true))
    await lib('y', 'y1')
    // The first build says that the pages hold the work of a step that is gone.
    for (let i = 0; i < 2; i++) await build('js')
    await change(two)
    expect(await build('gz')).toContain('not saved')
  },
  TIMEOUT,
)

it(
  'a page of a branch stays at a hit once the later step stamps it no more',
  async () => {
    const stamp =
      'for f in dist/*; do n=$(basename $f); if grep -q $n src/list; then grep -q made $f || echo made >> $f; elif grep -q made $f; then echo ${n}0 > $f; fi; done'
    const two = `${alsoRec(js(byRecord))}, ${gz(stamp)}`
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    await start(two)
    await list('x')
    await build('gz')
    await change(alsoRec(js(`${byRecord}; ${stamp}`)))
    await lib('z')
    await list('x z')
    await build('js')
    await change(two)
    await build('gz')
    await list('x')
    for (let i = 0; i < 3; i++) {
      await build('gz')
      expect([holds('x'), holds('y'), holds('z')]).toEqual(['x0\nmade', 'y0', 'z0'])
    }
  },
  TIMEOUT,
)

it.each([true, false])(
  'rights a later step gave a page go with a hit that names it no longer (first step ran alone before: %p)',
  async (alone) => {
    const rights =
      'for f in dist/*; do if grep -q $(basename $f) src/list; then chmod 755 $f; else chmod 644 $f; fi; done'
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    const first = alsoRec(js(byRecord)).replace(", 'src/**'", '')
    const two = `${first}, ${gz(rights)}`
    await start(two)
    await list('x')
    await build('gz')
    for (const d of ['dist', 'rec']) await rm(path.join(app, d), { recursive: true })
    await rm(path.join(root, '.vx/cache/kept'), { recursive: true })
    if (alone) {
      await change(first)
      await build('js')
      await change(two)
    }
    await list('x y')
    await build('gz')
    await list('x')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect(statSync(path.join(app, 'dist/y')).mode & 0o777).toBe(0o644)
    }
  },
  TIMEOUT,
)

it(
  'a page the first step itself gave other rights stays at a hit',
  async () => {
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    const stamp =
      'for f in dist/*; do n=$(basename $f); if grep -q $n src/list; then grep -q made $f || echo made >> $f; elif grep -q made $f; then echo ${n}0 > $f; fi; done'
    const two = (first: string): string =>
      `${alsoRec(js(first)).replace(", 'src/**'", '')}, ${gz(stamp)}`
    await start(two(byRecord))
    for (const names of ['x', 'x y', 'x']) {
      await list(names)
      await build('gz')
    }
    await change(two(`${byRecord}; chmod 755 dist/y`))
    await list('')
    await build('gz')
    await list('x')
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
    }
  },
  TIMEOUT,
)

it(
  'a page whose source went is gone from the second run on, and what follows is saved',
  async () => {
    const two = `${alsoRec(js(byRecord))}, ${gz(stampOf('made'))}`
    await start(
      two.replace("inputs: { files: ['src/**'] }", "inputs: { files: ['src/**', 'lib/**'] }"),
    )
    await build('gz')
    await lib('z')
    await build('gz')
    await rm(path.join(app, 'lib/z'))
    await build('gz')
    for (let i = 0; i < 2; i++) {
      expect(await build('gz')).not.toContain('not saved')
      expect(await dist()).toEqual(['x', 'y'])
    }
  },
  TIMEOUT,
)

it(
  'where the command that runs in place of a hit fails, the next run is right',
  async () => {
    const list = (names: string): Promise<void> => writeFile(path.join(app, 'src', 'list'), names)
    const stamp =
      '[ ! -e no-tool ] || exit 3; for f in dist/*; do grep -q $(basename $f) src/list || continue; grep -q made $f || echo made >> $f; done'
    await start(`${alsoRec(js(byRecord)).replace(", 'src/**'", '')}, ${ofAnother(gz(stamp))}`)
    await list('x')
    await build('gz')
    await list('x y')
    await build('gz')
    await list('x')
    await writeFile(path.join(app, 'no-tool'), '')
    expect((await vx(root, ['run', 'packages/app#gz'])).code).not.toBe(0)
    for (let i = 0; i < 2; i++) {
      await build('gz')
      expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
    }
    // Read only: nothing is saved, and what is above it starts clean alike.
    await rm(path.join(app, 'no-tool'))
    await list('x y')
    await build('gz')
    await list('x')
    for (let i = 0; i < 2; i++) await build('gz', '--cache-policy', 'local:r')
    expect([holds('x'), holds('y')]).toEqual(['x0\nmade', 'y0'])
  },
  TIMEOUT,
)
