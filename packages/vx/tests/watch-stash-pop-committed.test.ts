// A committed dist of an incremental tool, stashed and popped beside a watch.
import { existsSync } from 'node:fs'
import { unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import {
  app,
  dist,
  holds,
  removeEach,
  root,
  run,
  setUp,
  src,
  task,
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { SETTLE_MS, startWatch, until } from './helpers/watch-loop.js'
import { gitIn } from './helpers/workspace.js'

removeEach()

it(
  'the page of a renamed source stays after git stash -u and pop beside a watch',
  async () => {
    await setUp(
      `{ build: ${task('d', "inputs: { files: ['src/**'] },").replaceAll('.rec-d', 'dist/.rec')} }`,
    )
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\n')
    const git = gitIn(root)
    await run()
    git('add', '-A')
    git('commit', '-q', '-m', 'dist')
    const w = startWatch(root)
    const has = (f: string): boolean => existsSync(path.join(app, 'dist', f))
    const quiet = async (what: string, cond: () => boolean): Promise<void> => {
      await until(cond, what)
      let seen = -1
      while (seen !== w.cycles()) {
        seen = w.cycles()
        await Bun.sleep(SETTLE_MS)
      }
    }
    try {
      await quiet('the watch', () => w.out().includes('watching'))
      await unlink(path.join(app, 'src/two'))
      await src('one', 'v2')
      await src('three', 'v1')
      await quiet('the new page', () => has('three.d') && !has('two.d'))
      git('stash', '-q', '-u')
      await quiet('the stash', () => has('two.d') && !has('three.d'))
      git('stash', 'pop', '-q')
      await quiet('the pop', () => holds('one.d') === 'v2')
      // A build under way lifts the page out for a moment, and a runner that stands still holds it there.
      const pages = ['.rec', 'one.d', 'three.d']
      await until(() => Bun.deepEquals(dist(), pages), 'the pages')
      expect(dist()).toEqual(pages)
    } finally {
      w.proc.kill()
      await w.proc.exited
    }
  },
  TIMEOUT,
)
