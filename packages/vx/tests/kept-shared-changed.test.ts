// A step of a `dist` gets a new name, its cache turned on, or another place, or it comes back.
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'bun:test'
import { noteOf } from '../src/orchestrator/added-notes.js'
import { buildsAfterMoves } from './helpers/filled-dist.js'
import { app, removeEach, root, setUp, TIMEOUT } from './helpers/kept-shared-dist.js'
import { step } from './helpers/recorded-steps.js'
import { vx } from './helpers/vx.js'
import { addProject } from './helpers/workspace.js'

removeEach()

it.each([
  [
    'the first two change places, the first cached and the second not',
    'lists+ copies copies+~>> / 213:lists+ copies copies+~>>',
    '1111 set - rm - -',
  ],
  [
    'the last step is cached from now on, a file goes back and another is edited',
    'lists+ copies lists! / lists+ copies lists+!',
    '1331 3333+set 3331 a - - rm - -',
  ],
  [
    'the last step gets a new name with an edit, after a file moved',
    'copies+ lists copies+~>> / copies+ lists copies+~>>&',
    '3323 3223 c+set - - rm - -',
  ],
  [
    'the last step gets a new name, a file is edited then',
    'copies+ copies lists+~! / copies+ copies lists+~!&',
    '3333 set b - - rm - -',
  ],
  [
    'the last step gets a new name, a file moves then',
    'copies+ copies lists+! / copies+ copies lists+!&',
    '1113 set 1213 - - rm - -',
  ],
  [
    'the first step leaves as its file goes to the second, and comes back',
    'copies+ lists copies+>> / - lists copies+>>',
    '1332 - 2332+set set - - rm - -',
  ],
  [
    'another step takes the place of the first, which comes back',
    'copies+ - copies+>> / - lists copies+>> / copies+ lists copies+>>',
    '1113 2223+set set - - rm - -',
  ],
  [
    'a step that keeps its files takes the place of one that starts clean',
    'copies+~ - lists! / - copies+ lists!',
    '3111 2232+set - - rm - -',
  ],
  [
    'the last step gets a new name as a file goes to it, and one goes away then',
    'copies+ lists copies>> / copies+ lists copies>>&',
    '2222 2232+set - 2132 - - rm - -',
  ],
  [
    'the first two change places after a file went there and back',
    'lists+~ copies+ copies+~>> / 213:lists+~ copies+ copies+~>>',
    '1111 1211 1111 set - - - rm - -',
  ],
  [
    'the first two change places, and a file moves then',
    'lists~ copies+ copies~>> / 213:lists~ copies+ copies~>>',
    '1111 set 1311 - - rm - -',
  ],
  [
    'one step takes the place of another and a page with it, and both go back',
    '- finds finds+~ / copies~ - finds+~',
    '3333 set+3313 set+3323 - rm -',
  ],
])(
  'no file is gone or old as %s',
  async (_name, kinds, acts) => {
    await buildsAfterMoves(kinds, acts)
  },
  TIMEOUT,
)

it.each([
  ['', ''],
  [', and another command', 'true; '],
])(
  'a step gets a new name%s in two projects that build alike',
  async (_name, more) => {
    const tasks = (middle: string, also = ''): string =>
      `{ ${[
        step('s1', 'mkdir -p dist; echo > dist/one', "'src/**'", 'cache: true'),
        step(
          middle,
          `${also}grep -qx "$(cat src/one)" dist/rec || cp src/one dist/a; cat src/one > dist/rec`,
          "'src/**'",
          "dependsOn: ['s1'], cache: true",
        ),
        step(
          's3',
          '[ ! -e dist/a ] || grep -q made dist/a || echo made >> dist/a',
          "'src/**'",
          `dependsOn: ['${middle}'], cache: true`,
        ).replace(', clean: false', ''),
      ].join(', ')} }`
    await setUp(tasks('s2'))
    const second = await addProject(root, 'other', {
      config: `export default { tasks: ${tasks('s2')} }`,
      files: { 'src/one': 'v1\n' },
    })
    const build = async (): Promise<void> => {
      expect((await vx(root, ['lock'])).code).toBe(0)
      const r = await vx(root, ['run', 's3', '--all'])
      expect(r.code, r.text).toBe(0)
      expect([app, second].map((dir) => existsSync(path.join(dir, 'dist/a')))).toEqual([true, true])
    }
    await build()
    for (const dir of [app, second])
      await writeFile(
        path.join(dir, 'vx.config.mjs'),
        `export default { tasks: ${tasks('compile', more)} }`,
      )
    await build()
    await build()
  },
  TIMEOUT,
)

it(
  'a new step does not take the notes of one that fills another folder since',
  async () => {
    const fills = (name: string, more: string): string =>
      step(name, `mkdir -p dist other; echo > dist/${name}`, "'src/**'", more)
    const [first, last] = [fills('s1', 'cache: true'), "dependsOn: ['s1'], cache: true"]
    await setUp(`{ ${first}, ${fills('s2', last)} }`)
    const build = async (name: string): Promise<void> => {
      expect((await vx(root, ['lock'])).code).toBe(0)
      const r = await vx(root, ['run', `packages/app#${name}`])
      expect(r.code, r.text).toBe(0)
    }
    await build('s2')
    const its = `${noteOf(root, 'packages/app#s2')}.work`
    expect(existsSync(its)).toBe(true)
    const moved = fills('s2', last).replace("'dist/**'", "'other/**'")
    await writeFile(
      path.join(app, 'vx.config.mjs'),
      `export default { tasks: { ${first}, ${moved}, ${fills('s3', last)} } }`,
    )
    await build('s3')
    expect(existsSync(its)).toBe(true)
  },
  TIMEOUT,
)
