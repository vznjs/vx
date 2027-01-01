// The second half of committed-starts.test.ts, in a file of its own for its time.

import { existsSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { adder, at, build, freshEach, HIT, list, root, TIMEOUT } from './helpers/committed-adder.js'
import { git } from './helpers/workspace.js'

freshEach()

it(
  'a committed output git takes away and brings back is not said to hold a user’s text',
  async () => {
    await adder('', 'mkdir -p out; cat src/a.txt > out/list')
    git(root, 'rm', '-q', '-r', 'out')
    git(root, 'commit', '-q', '-m', 'none')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    await rm(at('out/list'))
    git(root, 'checkout', '-q', '--', 'out')
    expect(build()).not.toContain('replaced')
    expect(await list()).toBe('a')
  },
  TIMEOUT,
)

it(
  'what git holds of a committed output is not copied before a run goes over it',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    build()
    await rm(at('out/list'))
    git(root, 'checkout', '-q', '--', 'out')
    expect(build()).toMatch(HIT)
    expect(existsSync(at('.vx/cache/committed/overwritten'))).toBe(false)
  },
  TIMEOUT,
)

it(
  'a file only the command writes is not kept aside at each change and undo',
  async () => {
    await adder('', 'cat src/a.txt > out/list')
    build()
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'built')
    for (const v of ['b', 'c', 'd'])
      for (const text of [v, 'a']) {
        await Bun.write(at('src/a.txt'), `${text}\n`)
        const said = build()
        if (v !== 'b') expect(said).not.toContain('replaced')
        expect(await list()).toBe(text)
      }
  },
  TIMEOUT,
)

it(
  'a command that adds its own committed output to git is saved',
  async () => {
    // Within one tick of the disk's clock the `add` could be a checkout still.
    await adder('', 'rm out/list; cat src/a.txt > out/list; sleep 0.02; git add out')
    for (const v of ['b', 'c']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
      // Git's version moved with the `add`: a new key, and the same bytes.
      build()
      build()
      expect(build()).toMatch(HIT)
      expect(await list()).toBe(v)
    }
    // Written in place with the bytes git has: git only looked at it.
    await adder('', 'cat src/a.txt | cut -c1 > out/list; git add out')
    build()
    await Bun.write(at('src/a.txt'), 'a more\n')
    build()
    expect(build()).toMatch(HIT)
  },
  TIMEOUT,
)

it(
  'a command that writes a file only when it changes is not said to have written over a save',
  async () => {
    await adder('', '[ "$(cat src/a.txt)" = "$(cat out/list)" ] || cat src/a.txt > out/list')
    await Bun.write(at('src/a.txt'), 'base\n')
    build()
    for (const v of ['b', 'c', 'd']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      expect(build(), v).not.toContain('replaced')
      expect(await list()).toBe(v)
    }
  },
  TIMEOUT,
)

it(
  'a task judged by file times builds an edit made before it, not git’s version of its output',
  async () => {
    await adder('', '[ out/list -nt src/a.txt ] || cp src/a.txt out/list')
    for (const v of ['b', 'c', 'd']) {
      await Bun.write(at('src/a.txt'), `${v}\n`)
      build()
      expect(await list()).toBe(v)
    }
    // Laid back and left alone, it is as old as a zip takes.
    expect((await stat(at('out/list'))).mtime.getUTCFullYear()).toBeGreaterThanOrEqual(1980)
  },
  TIMEOUT,
)

/** Every task goes to an executor plugin whose `execute` is `body`. */
async function plugin(remote: boolean, body: string): Promise<void> {
  await Bun.write(
    at('.vx/down.mjs'),
    `import { appendFileSync } from 'node:fs'
import { definePlugin, executorFallback } from '${path.resolve(import.meta.dir, '../src/index.ts')}'
export default definePlugin({ dir: '${root}', dirname: '${root}' }, {
  executor: () => ({ name: 'down', capabilities: { remote: ${remote} }, async execute() { ${body} } }),
})`,
  )
  await Bun.write(
    at('.vx/workspace.mjs'),
    "import down from './down.mjs'\nexport default { plugins: [down] }\n",
  )
}
const page = (): Promise<string> => readFile(at('out/page'), 'utf8')

// No sandbox on this machine, or a plugin's server is down: the command never began.
it.each([false, true])(
  'lines typed between runs that could not start the command stay in the page (remote: %p)',
  async (remote) => {
    await adder()
    await plugin(remote, "throw new Error('server is down')")
    let text = 'page\n'
    for (const line of ['one', 'two', 'three']) {
      await Bun.write(at('out/page'), (text += `${line}\n`))
      expect(build()).toContain('server is down')
      expect(await page()).toBe(text)
    }
    expect(existsSync(at('.vx/cache/committed/replaced'))).toBe(false)
  },
  TIMEOUT,
)

it(
  'what git laid while a command could not start is no work of it',
  async () => {
    await adder()
    git(root, 'checkout', '-q', '-b', 'other')
    await Bun.write(at('out/page'), 'other\n')
    git(root, 'commit', '-q', '-am', 'other')
    git(root, 'checkout', '-q', '-')
    await plugin(
      false,
      `if (!(await Bun.file('${at('.tlaid')}').exists())) Bun.spawnSync(['git', 'checkout', 'other', '--', 'out/page'], { cwd: '${root}' })
       await Bun.write('${at('.tlaid')}', ''); throw new Error('server is down')`,
    )
    expect(build()).toContain('server is down')
    git(root, 'reset', '-q')
    build()
    expect(await page()).toBe('other\n')
  },
  TIMEOUT,
)

it(
  'a line typed while a remote holds a task it then gives back stays in the page',
  async () => {
    await adder()
    await plugin(
      true,
      `if (await Bun.file('${at('.tdone')}').exists()) throw executorFallback('no worker')
       await Bun.write('${at('.tdone')}', ''); appendFileSync('${at('out/page')}', 'typed\\n'); throw executorFallback('no worker')`,
    )
    build()
    expect(await page()).toBe('page\ntyped\n')
    for (const src of ['b', 'c']) {
      await Bun.write(at('src/a.txt'), `${src}\n`)
      build()
      expect(await page()).toBe('page\ntyped\n')
    }
  },
  TIMEOUT,
)
