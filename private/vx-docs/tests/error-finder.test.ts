// The error finder of the docs pages: a pasted refusal shows its own card.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Glob } from 'bun'
import { describe, expect, it } from 'bun:test'
import { cardOf, ERRORS } from '../src/components/docs/troubleshooting/errors.ts'
import { find } from '../src/components/docs/troubleshooting/finder.ts'

const CARDS = ERRORS.map(cardOf)

/** What vx printed for fifteen ordinary mistakes. */
const PRINTED: [code: string, text: string][] = [
  [
    'VX_E_LOCK',
    `✗ vx lock --check  packages/ui/vx.config.ts evaluates differently from the lock here — its config, a file it imports, the environment it reads, or a plugin or vx version changed; run 'vx lock'
  tasks.build.inputs.files[1]: (none) → "package.json"`,
  ],
  ['VX_E_LOCK', `✗ vx lock --check  packages/ui/vx.config.ts is not in the lock — run 'vx lock'`],
  [
    'VX_E_CONFIG',
    `✗ vx lock  lock not written

  packages/ui/vx.config.mjs:4:75
  tasks.build.outputs must be an object (fields: clean, files, workspaceFiles), not an array

    2 |   name: '@demo/ui',
    3 |   tasks: {
  > 4 |     build: { exec: { command: 'echo hi' }, inputs: { files: ['src/**'] }, outputs: ['dist'], cache: true },
      |                                                                           ^

  fix  use \`{ files: [...] }\``,
  ],
  [
    'VX_E_CONFIG',
    `✗ vx lock  lock not written

  packages/ui/vx.config.mjs:4:108
  tasks.build has unknown field "cahce"
  allowed: cache, dependsOn, description, exec, inputs, outputs

    2 |   name: '@demo/ui',
    3 |   tasks: {
  > 4 |     build: { exec: { command: 'echo hi' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cahce: true },
      |                                                                                                            ^

  fix  use cache`,
  ],
  [
    'VX_E_CONFIG',
    `✗ vx lock  lock not written

  packages/ui/vx.config.mjs:4:114
  Expected "}" but found "true"

    2 |   name: '@demo/ui',
    3 |   tasks: {
  > 4 |     build: { exec: { command: 'echo hi' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache true },
      |                                                                                                                  ^`,
  ],
  [
    'VX_E_CONFIG',
    `✗ vx lock  lock not written

  packages/ui/vx.config.mjs:4:31
  threw: foo is not defined

    2 |   name: '@demo/ui',
    3 |   tasks: {
  > 4 |     build: { exec: { command: foo }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      |                               ^`,
  ],
  [
    'VX_E_CYCLE',
    `✗ vx lock  lock not written

  dependsOn cycle: @demo/ui#build -> @demo/web#build -> @demo/ui#build — remove one edge of the loop`,
  ],
  [
    'VX_E_DEPENDS_ON',
    `✗ vx lock  lock not written

  packages/web/vx.config.mjs:4:14
  tasks.build.dependsOn names @demo/ui#biuld, but @demo/ui declares no task biuld

    2 |   name: '@demo/web',
    3 |   tasks: {
  > 4 |     build: { dependsOn: ['@demo/ui#biuld'], exec: { command: 'echo hi' }, inputs: { files: ['src/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      |              ^

  fix  use @demo/ui#build`,
  ],
  [
    'VX_E_DEPENDS_ON',
    `✗ vx lock  lock not written

  @demo/web#build: ^build needs project edges; add pnpm()/bun()/npm()/yarn() from @vzn/vx-lockfile to plugins in .vx/workspace.ts and install so its lockfile exists, or a plugin that returns \`deps\``,
  ],
  [
    'VX_E_OUTPUT_OVERLAP',
    `✗ vx lock  lock not written

  @demo/ui#build and @demo/ui#b2 both write dist/**
  vx clears a task's outputs before it runs, so one deletes the other's

  fix  give each task its own output path`,
  ],
  [
    'VX_E_INPUT_IS_OUTPUT',
    `✗ vx lock  lock not written

  packages/ui/vx.config.mjs:4:54
  tasks.build.inputs.files: every file "dist/**" in inputs.files selects is also its own output — vx removes a task's outputs before it runs, so the task would delete its own sources. A task that rewrites files in place (a formatter) declares no outputs.

    2 |   name: '@demo/ui',
    3 |   tasks: {
  > 4 |     build: { exec: { command: 'echo hi' }, inputs: { files: ['dist/**'] }, outputs: { files: ['dist/**'] }, cache: true },
      |                                                      ^`,
  ],
  [
    'VX_E_USAGE',
    `✗ vx run  unknown flag: --al

  see vx run --help

  fix  --all`,
  ],
  [
    'VX_E_UNKNOWN_COMMAND',
    `✗ vx  unknown command: biuld, a typo of the task \`build\`

  fix  vx run build --all`,
  ],
  [
    'VX_E_UNKNOWN_TASK',
    `✗ vx run  no projects declare task(s): biuld

  fix  build`,
  ],
  [
    'VX_E_UNKNOWN_PROJECT',
    `✗ vx show  unknown project or task: "@demo/uii"

  fix  @demo/ui`,
  ],
  [
    'VX_E_AFFECTED_BASE',
    `✗ vx run  git ref "origin/nope" did not resolve

  Pass a branch or commit you have locally`,
  ],
  [
    'VX_E_NO_HISTORY',
    `› vx why  no runs of @demo/web#build yet

  fix  vx run @demo/web#build`,
  ],
]

describe('the error finder', () => {
  it('finds the one card of a pasted refusal, line breaks kept or dropped', () => {
    const found = (as: (text: string) => string): string[][] =>
      PRINTED.map(([, text]) => find(as(text), CARDS))
    const wanted = PRINTED.map(([code]) => [code])
    expect(found((t) => t)).toEqual(wanted)
    expect(found((t) => t.replaceAll('\n', ''))).toEqual(wanted)
  })

  it('finds a code, a word, and nothing for noise', () => {
    expect(find('VX_E_FDS', CARDS)).toEqual(['VX_E_FDS'])
    expect(find('ulimit', CARDS)).toEqual(['VX_E_FDS'])
    expect(find('', CARDS)).toHaveLength(ERRORS.length)
    expect(find('zebra', CARDS)).toEqual([])
  })

  it('knows each message by words vx still prints', async () => {
    const src = path.resolve(import.meta.dir, '../node_modules/@vzn/vx/src')
    let core = ''
    for await (const f of new Glob('**/*.ts').scan(src))
      core += readFileSync(path.join(src, f), 'utf8')
    // A long message is several literals joined with `+`.
    const said = core.replace(/['"`]\s*\+\s*['"`]/g, '').replaceAll('\\`', '`')
    const stale = ERRORS.flatMap((e) =>
      e.prints.flatMap((p) => p.split('…').filter((piece) => !said.includes(piece.trim()))),
    )
    expect(stale).toEqual([])
  })
})
