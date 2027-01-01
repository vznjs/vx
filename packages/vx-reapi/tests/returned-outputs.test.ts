// Core's output rules, held to what a worker returned: a file it removed, one
// it never wrote, a link whose target stayed behind, a folder a `!` takes back.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { mkdir, readlink, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execDigestFor } from '../src/cache.js'
import { readTree } from '../src/tree.js'
import { ReapiClient } from '../src/wire.js'
import { executorRig, type Rig } from './helpers/executor-run.js'

let rig: Rig
beforeAll(async () => {
  rig = await executorRig()
})
afterAll(() => rig.stop())
afterEach(() => rig.reset())

const answer = (result: Record<string, unknown>): void => {
  rig.fake.onExecute = () => ({ response: { result: { exit_code: 0, ...result } } })
}
const files = (...globs: string[]) => ({ outputs: { files: globs, workspaceFiles: [] } })
const at = (rel: string) => path.join(rig.root, rel)
const text = (rel: string) => readFileSync(at(rel), 'utf8')
const refusal = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message,
  )

/** The git blob OID core hands a file by. */
const blobOf = (text: string): string =>
  new Bun.CryptoHasher('sha1').update(`blob ${text.length}\0${text}`).digest('hex')

describe('an output the command removed', () => {
  const upstream = async (): Promise<Record<string, unknown>> => {
    await mkdir(at('pkg/dist/maps'), { recursive: true })
    await writeFile(at('pkg/dist/app.js'), 'app')
    await writeFile(at('pkg/dist/maps/app.map'), 'map')
    const outputs = ['pkg/dist/app.js', 'pkg/dist/maps/app.map']
    return {
      ...files('dist/**'),
      inputs: {
        ...rig.request().inputs,
        upstream: [{ taskId: 'pkg#compile', hash: 'k-compile', outputs }],
      },
    }
  }

  it('leaves this disk too, and no record replays the result', async () => {
    const over = await upstream()
    answer({ output_directories: [{ path: 'dist', treeDigest: rig.tree({ 'app.js': 'app' }) }] })
    await rig.run({ ...over, cacheKey: 'k-strip' })
    expect([
      existsSync(at('pkg/dist/app.js')),
      existsSync(at('pkg/dist/maps/app.map')),
      rig.fake.actions.has(execDigestFor('k-strip').hash),
    ]).toEqual([true, false, false])
  })

  it('leaves it where the outputs would have stayed remote', async () => {
    const over = await upstream()
    answer({ output_directories: [{ path: 'dist', treeDigest: rig.tree({ 'app.js': 'app' }) }] })
    const res = await rig.run({ ...over, cacheKey: 'k-strip-late', download: 'deferred' })
    expect([res.outputs, existsSync(at('pkg/dist/maps/app.map'))]).toEqual([undefined, false])
  })

  it('a result that returns them all is recorded (control)', async () => {
    const over = await upstream()
    const tree = rig.tree({ 'app.js': 'app', 'maps/app.map': 'map' })
    answer({ output_directories: [{ path: 'dist', treeDigest: tree }] })
    await rig.run({ ...over, cacheKey: 'k-kept' })
    expect([
      existsSync(at('pkg/dist/maps/app.map')),
      rig.fake.actions.has(execDigestFor('k-kept').hash),
    ]).toEqual([true, true])
  })
})

describe('a folder where a committed output was a file or a link', () => {
  const icons = async (): Promise<void> => {
    await mkdir(at('pkg/src/icons'), { recursive: true })
    await writeFile(at('pkg/src/icons/a.svg'), 'source')
  }
  const over = (...inputs: string[]) => {
    const { inputs: base } = rig.request()
    return {
      ...files('dist/**'),
      inputs: { ...base, files: [...base!.files, ...inputs.map((p) => ({ path: p, digest: '' }))] },
    }
  }
  const built = () =>
    answer({
      output_directories: [{ path: 'dist', treeDigest: rig.tree({ 'icons/a.svg': 'new' }) }],
    })

  it('a link makes way, and what it led to is left alone', async () => {
    await icons()
    await mkdir(at('pkg/dist'))
    await symlink('../src/icons', at('pkg/dist/icons'))
    built()
    await rig.run(over('pkg/dist/icons'))
    expect([lstatSync(at('pkg/dist/icons')).isDirectory(), text('pkg/dist/icons/a.svg')]).toEqual([
      true,
      'new',
    ])
    expect(text('pkg/src/icons/a.svg')).toBe('source')
  })

  it('a file makes way', async () => {
    await mkdir(at('pkg/dist'))
    await writeFile(at('pkg/dist/icons'), 'a file')
    built()
    await rig.run(over('pkg/dist/icons'))
    expect(text('pkg/dist/icons/a.svg')).toBe('new')
  })
})

describe('an output never written, where nothing is brought here', () => {
  for (const [name, over] of [
    ['deferred', { download: 'deferred' }],
    ['remote only', { remoteOnly: true }],
  ] as const) {
    it(`${name}: is named, and the result is not recorded`, async () => {
      answer({})
      const cacheKey = `k-none-${name}`
      const res = await rig.run({ ...over, ...files('dist/**'), cacheKey })
      expect([res.outputsMissing, rig.fake.actions.has(execDigestFor(cacheKey).hash)]).toEqual([
        ['dist/**'],
        false,
      ])
    })

    it(`${name}: a written one is not (control)`, async () => {
      answer({ output_directories: [{ path: 'dist', treeDigest: rig.tree({ 'a.js': 'a' }) }] })
      const res = await rig.run({ ...over, ...files('dist/**'), cacheKey: `k-some-${name}` })
      expect(res.outputsMissing).toBeUndefined()
    })
  }
})

describe('an output inside a project nested in this one', () => {
  const nested = { files: ['**/dist/**'], workspaceFiles: [], nestedDirs: ['in'] }
  const both = () => ({
    output_directories: [
      { path: 'dist', treeDigest: rig.tree({ 'own.js': 'own' }) },
      { path: 'in/dist', treeDigest: rig.tree({ 'other.js': 'other' }) },
    ],
  })

  it('stays where it ran: it is that project’s, as here', async () => {
    answer(both())
    await rig.run({ outputs: nested })
    expect([existsSync(at('pkg/dist/own.js')), existsSync(at('pkg/in/dist'))]).toEqual([
      true,
      false,
    ])
  })

  it('does not count as one written', async () => {
    answer({ output_directories: both().output_directories.slice(1) })
    const res = await rig.run({ outputs: nested, download: 'deferred' })
    expect(res.outputsMissing).toEqual(['**/dist/**'])
  })
})

describe('an output that is a link', () => {
  it('to files no output names fails the task and says where they are', async () => {
    answer({ output_symlinks: [{ path: 'current', target: 'out/v1' }] })
    expect(await refusal(rig.run(files('current')))).toBe(
      'pkg#gen left its output pkg/current a link to pkg/out/v1, which none of its outputs name: the files stayed on the worker — declare pkg/out/v1 in outputs too, or run the task here with exec.remote: false',
    )
  })

  it('to files another output names is placed as the link it is', async () => {
    answer({
      output_symlinks: [{ path: 'current', target: 'out/v1' }],
      output_directories: [{ path: 'out', treeDigest: rig.tree({ 'v1/f': 'f' }) }],
    })
    await rig.run(files('current', 'out/**'))
    expect(await readlink(at('pkg/current'))).toBe('out/v1')
  })

  it('to files the worker was sent is placed too', async () => {
    const treeDigest = rig.tree({ 'v1/f': 'f' })
    rig.fake.actions.set(execDigestFor('k-up').hash, {
      exit_code: 0,
      output_files: [{ path: 'lib/one.js', digest: rig.fake.put(new Uint8Array([1])) }],
      output_directories: [
        {
          path: 'lib/dist',
          tree_digest: { hash: treeDigest.hash, size_bytes: treeDigest.sizeBytes },
        },
      ],
    })
    await mkdir(at('shared'))
    await writeFile(at('shared/v.css'), '.a{}')
    await symlink('../../shared', at('pkg/src/css'))
    const digest = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
    for (const target of ['../lib/one.js', '../lib/dist/v1', '../shared/v.css']) {
      answer({ output_symlinks: [{ path: 'current', target }] })
      await rig.run({
        ...files('current'),
        inputs: {
          ...rig.request().inputs,
          files: [
            { path: 'pkg/src/css', digest },
            { path: 'shared/v.css', digest: blobOf('.a{}') },
          ],
          upstream: [{ taskId: 'lib#build', hash: 'k-up', outputs: [] }],
        },
      })
      expect(await readlink(at('pkg/current'))).toBe(target)
    }
  })
})

describe('files a later task took away here', () => {
  const upstream = (indirect: boolean) => ({
    inputs: {
      ...rig.request().inputs,
      upstream: [
        {
          taskId: 'lib#build',
          hash: 'k-taken',
          outputs: ['lib/tmp.js'],
          ...(indirect ? { indirect: true } : {}),
        },
      ],
    },
  })

  it('are no loss below a dependency: a run here does not find them either', async () => {
    answer({})
    const res = await rig.run(upstream(true))
    expect([res.exitCode, res.warns]).toEqual([0, []])
  })

  it('are one in a dependency itself (control)', async () => {
    answer({})
    expect(await refusal(rig.run(upstream(false)))).toContain(
      'upstream lib#build outputs are neither on this machine nor in the remote store',
    )
  })
})

it('what a `!` takes back is neither brought nor recorded', async () => {
  const treeDigest = rig.tree({ 'index.html': 'i', 'cache/big.pack': 'p' })
  answer({ output_directories: [{ path: '.next', treeDigest }] })
  await rig.run({ ...files('.next/**', '!.next/cache/**'), cacheKey: 'k-next' })
  const record = JSON.stringify(rig.fake.actions.get(execDigestFor('k-next').hash))
  expect([
    existsSync(at('pkg/.next/index.html')),
    existsSync(at('pkg/.next/cache')),
    record.includes('.next/index.html'),
    record.includes('cache'),
  ]).toEqual([true, false, true, false])
})

describe('a linked input', () => {
  const linked = (dir: string, ...behind: { path: string; digest: string }[]) => ({
    inputs: {
      ...rig.request().inputs,
      files: [{ path: dir, digest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' }, ...behind],
    },
  })

  // Core names the real files behind a link, those outside the workspace by `../`.
  it('is sent with the real files it leads to, none from outside the workspace', async () => {
    await mkdir(at('shared/css'), { recursive: true })
    await writeFile(at('shared/css/v.css'), '.a{}')
    await symlink('../../shared/css', at('pkg/src/css'))
    await rig.run(
      linked(
        'pkg/src/css',
        { path: 'shared/css/v.css', digest: blobOf('.a{}') },
        { path: '../not-there/w.css', digest: blobOf('w') },
      ),
    )
    const sent = rig.sent()
    expect(sent).toMatchObject({
      'pkg/src/css': '-> ../../shared/css',
      'shared/css/v.css': '.a{}',
    })
    expect(JSON.stringify(sent)).not.toContain('w.css')
  })

  it('that leads through itself has nothing behind it', async () => {
    await symlink('loop/more', at('pkg/src/loop'))
    await rig.run(linked('pkg/src/loop'))
    expect(rig.sent()).toMatchObject({ 'pkg/src/loop': '-> loop/more' })
  })

  it("a dependency's link to a missing file reaches the worker", async () => {
    await symlink('gone.js', at('pkg/late.js'))
    await rig.run({
      inputs: {
        ...rig.request().inputs,
        upstream: [{ taskId: 'pkg#link', hash: 'k-link', outputs: ['pkg/late.js'] }],
      },
    })
    expect(rig.sent()['pkg/late.js']).toBe('-> gone.js')
  })
})

// Each dependant of one install read and decoded the listing of its whole
// node_modules again.
it('a Tree is read once for every task that asks', async () => {
  const digest = rig.tree({ 'a/package.json': '{}' })
  const before = rig.count('BatchReadBlobs') + rig.count('Read')
  const client = new ReapiClient({ endpoint: rig.fake.endpoint })
  try {
    const asked = { hash: digest.hash, size_bytes: digest.sizeBytes }
    const [one, two] = await Promise.all([readTree(client, asked), readTree(client, asked)])
    expect(await readTree(client, asked)).toBe(one)
    expect([two === one, rig.count('BatchReadBlobs') + rig.count('Read') - before]).toEqual([
      true,
      1,
    ])
  } finally {
    client.close()
  }
})
