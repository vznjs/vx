// A workspace whose directory shares a name with an npm package (`is-odd/`,
// named `odd-lib`) must not stand in for that package: another workspace's
// `is-odd` is the registry copy under `node_modules/is-odd`. Turbo resolved it
// to the directory, so an update was a stale hit (turborepo#15599); vx was
// probed clean on npm 10 in the 2026-12-28 sweep.
import { expect, it } from 'bun:test'
import { importerDigests, parseLockfile } from '../src/npm.js'

/** The layout npm 10 wrote for the probe, `odd` the registry `is-odd` version. */
function lock(odd = '3.0.0'): string {
  return JSON.stringify({
    name: 'root',
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', workspaces: ['is-odd', 'app'] },
      app: { name: 'app', version: '1.0.0', dependencies: { 'is-odd': '^3.0.0' } },
      'is-odd': { name: 'odd-lib', version: '1.0.0' },
      'node_modules/app': { resolved: 'app', link: true },
      'node_modules/odd-lib': { resolved: 'is-odd', link: true },
      'node_modules/is-odd': {
        version: odd,
        resolved: `https://registry.npmjs.org/is-odd/-/is-odd-${odd}.tgz`,
        integrity: `sha512-${odd}`,
        dependencies: { 'is-number': '^6.0.0' },
      },
      'node_modules/is-number': {
        version: '6.0.0',
        resolved: 'https://registry.npmjs.org/is-number/-/is-number-6.0.0.tgz',
        integrity: 'sha512-6',
      },
    },
  })
}

const digests = (text: string) => importerDigests(parseLockfile(text))

it('an update of the registry package re-keys its consumer, not the same-named directory', () => {
  const before = digests(lock())
  const after = digests(lock('3.0.1'))
  expect([...before.keys()].filter((k) => before.get(k) !== after.get(k))).toEqual(['app'])
})

it('CONTROL: the same lockfile digests the same', () => {
  expect(digests(lock())).toEqual(digests(lock()))
})
