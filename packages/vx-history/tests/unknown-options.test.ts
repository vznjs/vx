// A misspelt option was read as unset: Bun strips a config's types, so
// the factory saw the typo and the plugin quietly declined or kept its
// default. `vxHistory()` now refuse a key it does not read (stream F).
import { expect, it } from 'bun:test'
import { vxHistory } from '../src/index.js'

const refusal = (make: () => unknown): string => {
  try {
    make()
    return 'taken'
  } catch (err) {
    return (err as Error).message
  }
}

it('a misspelt option is refused, naming the nearest one', () => {
  expect(refusal(() => vxHistory({ windw: 5 } as never))).toBe(
    'vxHistory() has unknown option "windw" (allowed: assume, file, headers, issuer, memory, repository, reservations, resources, retries, timeoutMs, url, window) \u2014 did you mean window?',
  )
})

// The default branch is the workspace's `baseBranch`, which every
// remote reads: a second name for it here could only disagree.
it('defaultBranch is refused: baseBranch names the default branch', () => {
  expect(refusal(() => vxHistory({ defaultBranch: 'trunk' } as never))).toContain(
    'unknown option "defaultBranch"',
  )
})

it('no options is taken', () => {
  expect(refusal(() => vxHistory({}))).not.toContain('unknown option')
})

it('a resources value that is neither false nor an object is refused', () => {
  expect(refusal(() => vxHistory({ resources: null } as never))).toBe(
    'vxHistory() option "resources" must be false or an object, got null',
  )
  expect(refusal(() => vxHistory({ resources: true } as never))).toBe(
    'vxHistory() option "resources" must be false or an object, got true',
  )
  // JSON.stringify(NaN) is "null": the refusal named a value nobody wrote.
  expect(refusal(() => vxHistory({ resources: Number.NaN } as never))).toBe(
    'vxHistory() option "resources" must be false or an object, got NaN',
  )
  expect(refusal(() => vxHistory({ resources: false }))).toBe('taken')
  expect(refusal(() => vxHistory({ resources: { headroom: 1.2 } }))).toBe('taken')
})

it('an empty file is refused: it named the workspace root', () => {
  expect(refusal(() => vxHistory({ file: '' }))).toBe(
    'vxHistory() option "file" must be a path, got ""',
  )
  expect(refusal(() => vxHistory({ file: '.vx/timings.json' }))).toBe('taken')
})

// `~/t.json` wrote a folder called `~` at the workspace root.
it('a file starting at ~ or an env var is refused: vx expands neither', () => {
  for (const [f, at] of [
    ['~/t.json', '~'],
    ['~', '~'],
    ['$RUNNER_TEMP/t.json', '$RUNNER_TEMP'],
    ['${HOME}/t.json', '${HOME}'],
  ] as const)
    expect(refusal(() => vxHistory({ file: f }))).toBe(
      `vxHistory() option "file" ${JSON.stringify(f)} starts at ${JSON.stringify(at)}, which vx does not expand — ` +
        'write a path from the workspace root, or an absolute one (`${os.homedir()}/…`, `${process.env.X}/…`)',
    )
  for (const f of ['a~/t.json', 'x/$y.json', '/abs/t.json'])
    expect(refusal(() => vxHistory({ file: f }))).toBe('taken')
})

// Only the top level was checked: `resources: { headrom }` packed on the
// default headroom, and `{ cpu: 2 }` reserved no cores, both unsaid.
it('a misspelt key inside resources or a reservation is refused', () => {
  expect(refusal(() => vxHistory({ resources: { headrom: 1.5 } as never }))).toBe(
    'vxHistory() option "resources" has unknown option "headrom" (allowed: headroom) — did you mean headroom?',
  )
  expect(refusal(() => vxHistory({ reservations: { 'a#b': { cpu: 2 } as never } }))).toBe(
    'vxHistory() option "reservations["a#b"]" has unknown option "cpu" (allowed: cpus, memory) — did you mean cpus?',
  )
  expect(
    refusal(() => vxHistory({ reservations: { 'a#b': { cpus: 2, memory: Number('x') } } })),
  ).toBe('taken')
})

// A header it cannot send was refused once a server was named, so a
// laptop passed what failed the first CI run. A value is never printed.
it('a header it cannot send is refused at the call, with no url named', () => {
  expect(refusal(() => vxHistory({ headers: { Authorization: 'x' } }))).toBe(
    'vxHistory() option "headers" cannot set "Authorization"',
  )
  expect(refusal(() => vxHistory({ headers: { 'a b': 'x' } }))).toBe(
    'vxHistory() option "headers" cannot set "a b"',
  )
  expect(refusal(() => vxHistory({ headers: { a: 'x\ny' } }))).toBe(
    'vxHistory() option "headers.a" must be one line of text (its value is not printed)',
  )
  expect(refusal(() => vxHistory({ headers: { a: 'x', b: undefined } }))).toBe('taken')
})

// A name the request sets itself, in any case, was joined to its own value
// ("x, application/json") and the server refused every upload; vxCache()
// refuses such names (226034b744).
it('a header the request sets itself is refused, in any case', () => {
  for (const name of ['Content-Type', 'content-length'])
    expect(refusal(() => vxHistory({ headers: { [name]: 'x' } }))).toBe(
      `vxHistory() option "headers" cannot set "${name}"`,
    )
})
