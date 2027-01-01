// `outputs.clean: false` said once, in `.vx/workspace`, keeps what the same
// setting on each task keeps.
import { mkdir, rm, writeFile } from 'node:fs/promises'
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
  TIMEOUT,
} from './helpers/kept-shared-dist.js'
import { gitIn } from './helpers/workspace.js'
import { warnOnMove } from './helpers/warn-on-move.js'

warnOnMove()

removeEach()

const keepAll = (): Promise<void> =>
  writeFile(
    path.join(root, '.vx/workspace.mjs'),
    `export default { plugins: [], outputs: { clean: false },
       run: { rules: { exclusiveOutputs: false } } }`,
  )

it(
  'text saved in a page git holds while a build fails stays',
  async () => {
    // It adds to its last list, less what it generated then.
    const command =
      'if [ -e die ]; then rm die; echo mine > dist/page; exit 1; fi; ' +
      'grep -v ^GEN dist/list > .rec-l; echo GEN $(cat src/one) >> .rec-l; cat .rec-l > dist/list'
    await setUp(`{ build: { exec: { command: ${JSON.stringify(command)} },
      inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true } }`)
    await keepAll()
    await writeFile(path.join(root, '.gitignore'), '.vx/cache/\n.vx/tmp/\ndie\n.rec-*\n')
    const list = (text: string) => Bun.write(path.join(app, 'dist/list'), text)
    await list('base\n')
    await writeFile(path.join(app, 'dist/page'), 'page\n')
    gitIn(root)('add', '-A')
    gitIn(root)('commit', '-q', '-m', 'dist')
    await list('typed\nGEN v1\n')
    await run()
    gitIn(root)('add', '-A')
    await writeFile(path.join(app, 'die'), '')
    await src('one', 'v2')
    await run(1)
    for (let i = 0; i < 2; i++) {
      await run()
      expect(holds('page')).toBe('mine')
    }
  },
  TIMEOUT,
)

it(
  'a source of a task with no command is saved while the build runs',
  async () => {
    await setUp(`{
      from: { inputs: { files: ['src/**'] } },
      build: { dependsOn: ['from'], inputs: { files: [] }, outputs: { files: ['dist/**'] }, cache: true,
        exec: { command: 'mkdir -p dist; cp src/one dist/one; echo v2 > ../../saved/one' } } }`)
    await keepAll()
    // Reached by another way than the task's own folder: a person's save.
    await mkdir(path.join(root, 'saved'))
    await rm(path.join(root, 'saved'), { recursive: true })
    await Bun.$`ln -s packages/app/src saved`.cwd(root).quiet()
    await run()
    expect(dist()).toEqual(['one'])
  },
  TIMEOUT,
)
