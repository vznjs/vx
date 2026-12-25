// Text saved in a committed output while the task's sandbox is built, after
// vx looked at the file and before the command starts, is what the command
// started from: taken for its own write, the next build threw it away.

import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'bun:test'
import { at, freshEach, root, TIMEOUT } from './helpers/committed-adder.js'
import { SANDBOX_INDEX } from './helpers/core-index.js'
import { sandboxAvailable } from './helpers/sandbox-gate.js'
import { vxSync } from './helpers/vx.js'
import { git } from './helpers/workspace.js'

const available = await sandboxAvailable('save before start test')

/** The sandbox plugin, which first saves what `.tsave` names. */
const SAVES = `import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { sandbox } from ${JSON.stringify(SANDBOX_INDEX)}
const plugin = sandbox()
const runSandboxed = (args) => {
  // At the first start, or at the second (.tsecond).
  if (existsSync('.tsecond')) rmSync('.tsecond')
  else if (existsSync('.tsave')) {
    appendFileSync(readFileSync('.tsave', 'utf8'), 'typed\\n')
    rmSync('.tsave')
  }
  return plugin.sandbox.runSandboxed(args)
}
export default { plugins: [{ ...plugin, sandbox: { ...plugin.sandbox, runSandboxed } }] }
`

describe.skipIf(!available)('text saved while the sandbox is built', () => {
  freshEach()

  it.each([
    ['in the page the task writes', 'docs/page', 'cache: true,', '', ''],
    ['in a page it never writes', 'docs/guide', 'cache: true,', '', ''],
    ['beside an uncached task', 'docs/page', '', '', ''],
    ['with clean: false', 'docs/page', 'cache: true,', ', clean: false', ''],
    [
      'before a try that fails',
      'docs/page',
      'cache: true,',
      '',
      '[ -e tmp/.tried ] || { touch tmp/.tried; exit 1; }; ',
    ],
  ])(
    '%s stays',
    async (_, page, cache, clean, first) => {
      const line =
        'grep -v ^GEN docs/page > tmp/.tnew; echo GEN $(cat src/a) >> tmp/.tnew; cat tmp/.tnew > docs/page'
      await Bun.write(
        at('vx.config.mjs'),
        `export default { tasks: { build: { ${cache}
          exec: { command: '${first}${line}'${first === '' ? '' : ', retries: 1'},
            sandbox: { allow: { read: ['.'], write: ['docs/', 'tmp/'] } } },
          inputs: { files: ['src/**'] }, outputs: { files: ['docs/**']${clean} } } } }`,
      )
      await Bun.write(at('.vx/workspace.mjs'), SAVES)
      await Bun.write(at('src/a'), 'a1\n')
      await Bun.write(at('docs/page'), 'page\nGEN a1\n')
      await Bun.write(at('docs/guide'), 'guide\n')
      await Bun.write(at('tmp/.tnew'), '')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'fixture')
      const build = async (src: string): Promise<void> => {
        await Bun.write(at('src/a'), `${src}\n`)
        const r = vxSync(root, ['run', 'build'])
        expect(r.code, r.text).toBe(0)
      }
      await Bun.write(at('.tsave'), page)
      await build('a2')
      await build('a3')
      const wrote = page === 'docs/page'
      expect(await readFile(at('docs/page'), 'utf8')).toBe(
        wrote ? 'page\ntyped\nGEN a3\n' : 'page\nGEN a3\n',
      )
      expect(await readFile(at('docs/guide'), 'utf8')).toBe(wrote ? 'guide\n' : 'guide\ntyped\n')
      // CONTROL: what the task itself wrote is no user's text.
      await build('a4')
      expect((await readFile(at('docs/page'), 'utf8')).match(/GEN/g)).toHaveLength(1)
    },
    TIMEOUT,
  )

  it.each([
    ['before a second try', true],
    ['in a page an earlier task adds to', false],
  ])(
    '%s stays',
    async (_, second) => {
      const box = `sandbox: { allow: { read: ['.'], write: ['docs/', 'tmp/'] } }`
      const line = (n: string): string =>
        `grep -v ^${n} docs/page > tmp/.t${n}; echo ${n} $(cat src/a) >> tmp/.t${n}; cat tmp/.t${n} > docs/page`
      await Bun.write(
        at('vx.config.mjs'),
        second
          ? `export default { tasks: { build: { cache: true,
              exec: { command: '[ -e tmp/.tried ] && rm tmp/.tried || { touch tmp/.tried; exit 1; }; ${line('GEN')}', retries: 1, ${box} },
              inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } } } }`
          : `const add = (command, dependsOn) => ({ cache: true, dependsOn, exec: { command, ${box} },
              inputs: { files: ['src/**'] }, outputs: { files: ['docs/**'] } })
            export default { tasks: { nav: add('${line('NAV')}', []), build: add('${line('GEN')}', ['nav']) } }`,
      )
      const rules = ', run: { rules: { exclusiveOutputs: false } } }\n'
      await Bun.write(at('.vx/workspace.mjs'), SAVES.replace(/ }\n$/, second ? '$&' : rules))
      await Bun.write(at('src/a'), 'a1\n')
      await Bun.write(at('docs/page'), 'page\n')
      await Bun.write(at('tmp/.t'), '')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'fixture')
      for (const src of ['a2', 'a3', 'a4']) {
        await Bun.write(at('src/a'), `${src}\n`)
        if (src === 'a3') {
          await Bun.write(at('.tsave'), 'docs/page')
          await Bun.write(at('.tsecond'), '')
        }
        const r = vxSync(root, ['run', 'build'])
        expect(r.code, r.text).toBe(0)
      }
      expect(await readFile(at('docs/page'), 'utf8')).toContain('typed')
    },
    TIMEOUT,
  )

  // The sandbox takes hard links of what a folder with links holds.
  it(
    'nothing saved: a folder that holds links is cached',
    async () => {
      const command =
        'mkdir -p docs/v2; cat src/a > docs/v2/p; ln -sfn v2 docs/latest; ln -sfn v2/p docs/p'
      await Bun.write(
        at('packages/a/vx.config.mjs'),
        `export default { tasks: { build: { cache: true,
          exec: { command: 'cd ../..; ${command}'.replaceAll('src/a', 'packages/a/src/a'),
            sandbox: { allow: { read: ['.'], write: ['.', '../../docs/'] } } },
          inputs: { files: ['src/**'] }, outputs: { files: [], workspaceFiles: ['docs/**'] } } } }`,
      )
      await Bun.write(at('packages/a/package.json'), '{"name":"a"}')
      await Bun.write(at('.vx/workspace.mjs'), SAVES)
      const build = async (src: string): Promise<string> => {
        await Bun.write(at('packages/a/src/a'), `${src}\n`)
        const r = vxSync(root, ['run', 'build', '--all'])
        expect(r.code, r.text).toBe(0)
        return r.text
      }
      await build('a1')
      git(root, 'add', '-A')
      git(root, 'commit', '-q', '-m', 'built')
      expect(await build('a2')).toContain('local 1↑')
      expect(await build('a3')).toContain('local 1↑')
    },
    TIMEOUT,
  )
})
