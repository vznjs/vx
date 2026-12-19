import { expect, it } from 'bun:test'
import { GitFilesCache } from '../src/cache/index.js'

it('reads each changed path once per input glob, across the tasks that ask', () => {
  const cache = new GitFilesCache()
  cache.set('/p', ['a.txt'])
  let reads = 0
  const glob = new Bun.Glob('src/**')
  const counted = Object.assign(Object.create(glob) as Bun.Glob, {
    match: (rel: string) => (reads++, glob.match(rel)),
  })
  for (let t = 0; t < 200; t++) {
    cache.markOutputsChanged('/p', [`out/d${t}/v`])
    expect(cache.snapshotFor('/p', [counted])).toEqual(['a.txt'])
  }
  // Read from the start for each task: 20 100 reads for 200 tasks, 10 s
  // of a 9000-task run writing into one project (2026-10-25).
  expect(reads).toBe(200)
  cache.markOutputsChanged('/p', ['src/x.ts'])
  expect(cache.snapshotFor('/p', [counted])).toBeUndefined()
  expect(cache.snapshotFor('/p', [counted])).toBeUndefined()
  expect(reads).toBe(201)
  cache.set('/p', ['a.txt'])
  expect(cache.snapshotFor('/p', [counted])).toEqual(['a.txt'])
})

it('keeps a file identity until a write to it, and none hashed before one', () => {
  const cache = new GitFilesCache()
  cache.set('/p', ['a.txt'])
  const at = cache.factsEpoch
  cache.learnIdentities(new Map([['/p/a.txt', '100644:aa']]), at)
  expect(cache.identityOf('/p/a.txt')).toBe('100644:aa')
  // A marked write takes its own paths' identities, not the others'.
  cache.markOutputsChanged('/p', ['out/x'])
  expect(cache.identityOf('/p/a.txt')).toBe('100644:aa')
  cache.markOutputsChanged('/p', ['a.txt'])
  expect(cache.identityOf('/p/a.txt')).toBeUndefined()
  // Hashed while the facts stood at `at`, learned after the write: the
  // bytes it names may be gone.
  cache.learnIdentities(new Map([['/p/a.txt', '100644:aa']]), at)
  expect(cache.identityOf('/p/a.txt')).toBeUndefined()
  cache.learnIdentities(new Map([['/p/a.txt', '100644:bb']]), cache.factsEpoch)
  expect(cache.identityOf('/p/a.txt')).toBe('100644:bb')
  // A listing again writes nothing; an undeclared write may have moved anything.
  cache.set('/p', ['a.txt'])
  expect(cache.identityOf('/p/a.txt')).toBe('100644:bb')
  cache.delete('/p')
  expect(cache.identityOf('/p/a.txt')).toBeUndefined()
  cache.learnIdentities(new Map([['/p/a.txt', '100644:bb']]), cache.factsEpoch)
  cache.clear()
  expect(cache.identityOf('/p/a.txt')).toBeUndefined()
})

it('a write in a folder git ignores whole keeps the listing, until a .gitignore is written', () => {
  const cache = new GitFilesCache()
  cache.setIgnored('/w', ['p/gen/', 'p/x/c.txt'])
  cache.set('/w/p', ['src/a.ts'])
  const globs = [new Bun.Glob('src/**'), new Bun.Glob('gen/**'), new Bun.Glob('x/**')]
  cache.markOutputsChanged('/w/p', ['gen/g.txt', 'gen/sub/h.txt'])
  // No rule takes back a file whose folder is excluded: no listing gains it.
  expect(cache.snapshotFor('/w/p', globs)).toEqual(['src/a.ts'])
  // Ignored by name only: a new name beside it may be listed.
  cache.markOutputsChanged('/w/p', ['x/d.txt'])
  expect(cache.snapshotFor('/w/p', globs)).toBeUndefined()
  cache.set('/w/p', ['src/a.ts'])
  cache.markOutputsChanged('/w/p', ['gen/g.txt'])
  expect(cache.snapshotFor('/w/p', globs)).toEqual(['src/a.ts'])
  // The rules may have moved: the path passed over is read again.
  cache.markOutputsChanged('/w/p', ['.gitignore'])
  expect(cache.snapshotFor('/w/p', globs)).toBeUndefined()
})

it('an undeclared write elsewhere may have been a .gitignore: the ignored folder counts no more', () => {
  const cache = new GitFilesCache()
  cache.setIgnored('/w', ['p/gen/'])
  cache.set('/w/p', ['src/a.ts'])
  cache.set('/w/q', ['b.ts'])
  const globs = [new Bun.Glob('gen/**')]
  cache.markOutputsChanged('/w/p', ['gen/g.txt'])
  expect(cache.snapshotFor('/w/p', globs)).toEqual(['src/a.ts'])
  cache.delete('/w/q')
  expect(cache.snapshotFor('/w/p', globs)).toBeUndefined()
})

it('a partition kept past a write in an ignored folder goes once the rules move', () => {
  const cache = new GitFilesCache()
  cache.setIgnored('/w', ['p/gen/'])
  cache.set('/w/p', ['src/a.ts'])
  cache.set('/w/q', ['b.ts'])
  expect(cache.writesOnlyIgnored('/w/p', ['gen'])).toBe(true)
  expect(cache.has('/w/p')).toBe(true)
  // A restored `.gitignore` may list what the kept write made.
  cache.markOutputsChanged('/w/q', ['.gitignore'])
  expect(cache.has('/w/p')).toBe(false)
  expect(cache.has('/w/q')).toBe(true)
  cache.set('/w/p', ['src/a.ts'])
  expect(cache.writesOnlyIgnored('/w/p', ['gen'])).toBe(false)
})

it('a command that may write past ignored folders may move the rules', () => {
  const cache = new GitFilesCache()
  cache.setIgnored('/w', ['p/gen/', 'p/dist/'])
  cache.set('/w/p', ['src/a.ts'])
  const globs = [new Bun.Glob('gen/**')]
  cache.markOutputsChanged('/w/p', ['gen/g.txt'])
  cache.commandRan('/w/p', ['gen', 'dist'])
  expect(cache.snapshotFor('/w/p', globs)).toEqual(['src/a.ts'])
  // Unsandboxed, or granted a folder git lists: a `.gitignore` may be new.
  cache.commandRan('/w/p', undefined)
  expect(cache.snapshotFor('/w/p', globs)).toBeUndefined()
})

it('a folder ignored at or above the partition is no rule of its own listing', () => {
  const cache = new GitFilesCache()
  // An embedded repo inside the outer repo's ignored `vendor/`.
  cache.setIgnored('/w', ['vendor/'])
  cache.set('/w/vendor/lib', ['src/a.ts'])
  cache.markOutputsChanged('/w/vendor/lib', ['src/new.ts'])
  expect(cache.snapshotFor('/w/vendor/lib', [new Bun.Glob('src/**')])).toBeUndefined()
  expect(cache.writesOnlyIgnored('/w/vendor/lib', ['src'])).toBe(false)
})

it('a sandbox writing nothing moves no rules; a restored workspace .gitignore does', () => {
  const cache = new GitFilesCache()
  cache.setIgnored('/w', ['p/gen/'])
  cache.set('/w/p', ['src/a.ts'])
  const globs = [new Bun.Glob('gen/**')]
  cache.markOutputsChanged('/w/p', ['gen/g.txt'])
  cache.commandRan('/w/p', [])
  expect(cache.snapshotFor('/w/p', globs)).toEqual(['src/a.ts'])
  // In no partition: the root is no project here.
  cache.markWorkspaceOutputsChanged('/w', ['.gitignore'])
  expect(cache.snapshotFor('/w/p', globs)).toBeUndefined()
})
