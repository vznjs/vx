// Steps whose tool writes only what its record names as changed, as `tsc --incremental`, and stops of them.
import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { app, root } from './kept-shared-dist.js'
import { BIN } from './vx.js'

export const COMPILE =
  'mkdir -p dist .rec-js; for f in lib/*; do cmp -s $f .rec-js/$(basename $f) || { cp $f dist/; cp $f .rec-js/; }; done'
/** One page more of each source beside it, by a record of its own. */
export const TYPES =
  'mkdir -p .rec; for f in lib/*; do b=$(basename $f); cmp -s $f .rec/$b || { cp $f dist/$b.d; cp $f .rec/; }; done'
export const BANNER =
  'for f in dist/*; do grep -qF "$(cat src/version)" $f || cat src/version >> $f; done'
export const step = (name: string, command: string, files: string, more: string): string =>
  `${name}: { exec: { command: '${command}' }, inputs: { files: [${files}] },
     outputs: { files: ['dist/**'], clean: false }, ${more} }`
export const js = (cached = false): string => step('js', COMPILE, "'lib/**'", `cache: ${cached}`)
export const banner = (after: string): string =>
  step('banner', BANNER, "'src/version'", `dependsOn: ['${after}'], cache: true`)

/** Writes what differs from its record. */
export const BY = (record: string): string =>
  `mkdir -p dist .r; for f in lib/*; do b=$(basename $f); cmp -s $f ${record}$b || { cp $f dist/$b; cp $f ${record}$b; }; done`
/** A last step of the default clean, never cached. */
export const last = (command: string, after: string): string =>
  step('last', command, '', `dependsOn: ['${after}'], cache: false`).replace(', clean: false', '')
export const rename = (to: string): string => `for f in dist/?; do [ ! -e $f ] || mv $f ${to}; done`

export const lib = (name: string, text: string): Promise<void> =>
  writeFile(path.join(app, 'lib', name), `${text}\n`)

export async function killedIn(
  later: string,
  signal: 'SIGKILL' | 'SIGINT' = 'SIGKILL',
): Promise<void> {
  await rm(path.join(app, 'gen'))
  await writeFile(path.join(app, 'hold'), '')
  const run = Bun.spawn([process.execPath, BIN, 'run', `packages/app#${later}`], {
    cwd: root,
    env: { ...process.env, CI: '' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  while (!existsSync(path.join(app, 'gen'))) await Bun.sleep(5)
  run.kill(signal)
  await run.exited
  await rm(path.join(app, 'hold'))
}
export const later = (first = ''): string => `later: { dependsOn: ['js'], cache: false,
  inputs: { files: [] }, exec: { command: '${first}touch gen; while [ -e hold ]; do sleep 0.02; done' } }`

// One page cut half way, the record not written yet.
export const SLOW = COMPILE.replace(
  'cp $f dist/;',
  '[ ! -e hold ] || { echo HALF > dist/$(basename $f); touch gen; while [ -e hold ]; do sleep 0.02; done; }; $&',
)
export const slow = (cached: boolean, record = '.rec-js'): string =>
  step('js', SLOW.replaceAll('.rec-js', record), "'lib/**'", `cache: ${cached}`)

// Every page is in the record, and the stop comes after that.
export const RECORDED = `${COMPILE}; [ ! -e hold ] || { touch gen; while [ -e hold ]; do sleep 0.02; done; }`

export const touch = (name: string): Promise<void> => writeFile(path.join(app, name), '')
